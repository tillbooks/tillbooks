/**
 * B02, time -> billing bridge: billable `time_entry` rows (B01) become A11 invoice DRAFT lines, and the
 * billable-but-unbilled pile is exposed as a WIP read model (P5). Disjoint from B01's `src/core/time/time.ts`:
 * B02 consumes B01's spine, it does not fork it.
 *
 * THE MONEY-PATH DISCIPLINE, stated where it is enforced:
 *  - B02 OPENS NO POSTING PATH (§H-LEDGER, P3). `generateInvoice` delegates to A10 `createDocument` (type
 *    `invoice`, a DRAFT that posts nothing); A11 -> A02 own the only journal entry, at issue. B02 mints no
 *    `postEntry`, stores no total, and computes no VAT amount. It attaches each line the A05 `tax_code` it
 *    resolved (§H-VAT-TRACE); A11 resolves the amount at issue.
 *  - ONE ELIGIBILITY CHOKEPOINT (D239 P0). `eligibleEntries` is the only place the predicate lives: billable, on
 *    no invoice line, `approved` or `locked` (`billing.locked_time`, e2), not covered by a running Mandat
 *    (`retainers/coverage.ts`, D234 W0), and on a project billed by the hour (a fixed-fee or not-billable
 *    project's hours never reach an hours line, pj-proj-fixed-fee). Preview, generation, WIP and the "all open"
 *    selection read through it.
 *  - NO DOUBLE-BILLING. Every selected entry is pre-checked against the chokepoint before any write; inside the
 *    transaction the one conditional claim (`time/claim.ts`, D234 W3, shared with the Mandat draw) flips each
 *    entry, and a lost race rolls the whole draft back (`already_billed`). The idempotency key makes a replay a
 *    no-op.
 *  - AN HOUR COMES BACK WHEN ITS LINE GOES (D239 pj-use-draft-cancel). A10's draft-line seam
 *    (`sales/draftLineHooks.ts`) calls B02 when a draft is cancelled or its lines rewritten, in A10's own
 *    transaction: an hour follows its line or returns to the status it was billed from (`billed_from_status`:
 *    a locked hour is locked again). Every give-back writes a `time_billing_release` row.
 *  - THE SINGLE ROUNDING POINT is the time entry (P2). `value = entryValueMinor(billedMinutes, rate)`, B01's
 *    round-once helper, so preview == time_list == invoice line == WIP to the Rappen. Every line is an INTEGER SUM
 *    of entry values. A line is priced `hours x rate` only when `lineGross` returns exactly that sum
 *    (`billing.line_style = hours_rate`, n9); otherwise it is qty 1 at the summed value, hours and rate in its text.
 *  - THE LINE BOOKS RIGHT (D239 P1). Each entry resolves its account (the activity item's, else
 *    `billing.time_revenue_account`, 3400 for new books) and its VAT code (the activity's, else the account's
 *    default; AUSLAND0 for a customer abroad, MWSTG Art. 8 Abs. 1); a VAT-registered book never bills an hour
 *    without a code (`vat_code_missing`). A line never merges two projects, accounts, codes, VAT rates or (priced
 *    by the hour) two rates, and names its service period from its entries' Swiss days (MWSTG Art. 26 Abs. 2
 *    lit. c).
 *  - A KOSTENDACH HOLDS (US-B02.35, `projects/ceiling.ts`). Hours of a project with a ceiling are billed up to what is
 *    left of it. `billing.project_ceiling` says what happens to the rest: `cut` bills the hours and takes the rest off
 *    their lines as a discount the customer sees, `hold` leaves them in the pile, `warn` bills them all and says so.
 *    What is left is read again inside the transaction, so two drafts never share one rest.
 *  - §H-TENANT. Every read and write scopes to `ctx.workspaceId`.
 *
 * THE TX-ATOMICITY DISCIPLINE: `ctx.store.tx` and `rememberIdempotent` roll back ONLY on a throw. Every refusable
 * condition is pre-checked as a pure READ before any write; the in-transaction failures THROW `BillingAbort` and
 * are translated outside.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { entryValueMinor, billedMinutesOf, overlapPairs } from '../time/index.js';
import { workDayOf, throughDayUtc, dayStartUtc } from '../time/day.js';
import { resolveTax } from '../vat/index.js';
import { isVatRegisteredBook, hasTaxCode, vatCodeOfTheDay } from '../vat/generatedLineTax.js';
import { methodOn } from '../vat/saldoGenerations.js';
import { createDocument, passWarnings } from '../sales/document.js';
import type { DocumentLineInput } from '../sales/document.js';
import { getSetting } from '../settings/settings.js';
import { setAccountOverride } from '../sales/writtenAccount.js';
import { mandateCoverage } from '../retainers/coverage.js';
import { isMandateInvoice } from '../retainers/voidDraft.js';
import { claimTimeEntries, type TimeClaim } from '../time/claim.js';
import { tryMoveStatus } from '../customization/process/statusDoor.js';
import {
  captureRebill,
  openRebillItems,
  outputCodeAtPurchaseRate,
  rebillPriceOf,
  rebillSource,
  releaseRebillOnLines,
  type RebillItem,
} from './rebill.js';
import { goodsGivenBackBy, takeBackGoods } from './stockGoods.js';
import { lineGross } from '../sales/lineAmount.js';
import { apportionNet } from '../sales/apportion.js';
import { isGovernedSeat } from '../access/capability.js';
import { ceilingBilled, ceilingMinorOf, ceilingStanding, HOURS_LINES_SQL } from '../projects/ceiling.js';
import type { CeilingProject } from '../projects/ceiling.js';
import { creditsQuantity, givenBackSql } from '../sales/creditLine.js';
import { fixedPattern } from '../text/pattern.js';

/** How a generated invoice groups its source entries into lines (pj-bill-group). */
export const BILLING_GROUP_BY = ['project', 'phase', 'activity', 'person', 'day', 'entry'] as const;
export type BillingGroupBy = (typeof BILLING_GROUP_BY)[number];

function isGroupBy(value: unknown): value is BillingGroupBy {
  return typeof value === 'string' && (BILLING_GROUP_BY as readonly string[]).includes(value);
}

/** The service-abroad code generation 20 seeds (Ziffer 221). */
const ABROAD_CODE = 'AUSLAND0';
/** Countries inside the Swiss VAT territory (MWSTG Art. 3 lit. a: Switzerland and the Principality of Liechtenstein). */
const SWISS_VAT_TERRITORY = new Set(['CH', 'LI']);

// --- small readers -----------------------------------------------------------------------------------

const COLUMN_CACHE = new WeakMap<object, Map<string, boolean>>();

/** Whether a column exists on this database (columns a sibling capability adds, read before they land). */
export function hasColumn(ctx: WorkspaceContext, table: string, column: string): boolean {
  const db = ctx.store.db as unknown as object;
  let cache = COLUMN_CACHE.get(db);
  if (cache === undefined) {
    cache = new Map();
    COLUMN_CACHE.set(db, cache);
  }
  const key = `${table}.${column}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const rows = ctx.store.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  const found = rows.some((r) => r.name === column);
  cache.set(key, found);
  return found;
}

/** The bare day from the injected clock, as the book's Swiss day (never the wall clock). */
function today(ctx: WorkspaceContext): string {
  return workDayOf(ctx, ctx.clock.now());
}

function isDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** One eligible time entry, joined to its project and the project's client. */
export interface BillableRow {
  id: string;
  user_id: string;
  project_id: string;
  phase_id: string | null;
  started_at: string;
  minutes: number | null;
  billable_minutes?: number | null;
  item_id?: string | null;
  travel_minutes?: number | null;
  travel_km?: number | null;
  travel_cost_minor?: number | null;
  billable: number;
  notes: string | null;
  status: string;
  rate_minor: number;
  rate_currency: string;
  invoice_line_id: string | null;
  project_contact_id: string | null;
  project_name: string;
  phase_name: string | null;
}

/** Abort the transaction so a partial write rolls back and nothing is memoised (the A10 pattern). */
class BillingAbort {
  constructor(public readonly result: Result) {}
}

/** What an invoice does with hours beyond the Kostendach of their project (US-B02.35). */
export const PROJECT_CEILING_MODES = ['cut', 'hold', 'warn'] as const;
export type ProjectCeilingMode = (typeof PROJECT_CEILING_MODES)[number];

/** The Kostendach of one project beside the hours somebody wants to bill. */
interface CeilingPlan {
  projectId: string;
  currency: string;
  ceilingMinor: number;
  /** On invoices and drafts already. */
  billedMinor: number;
  /** What can still be billed. */
  restMinor: number;
  /** What the hours of this selection come to. */
  selectedMinor: number;
  /** The part of the selection beyond the rest. */
  overMinor: number;
}

/** The plans of the projects in `rows` that have a Kostendach, and by project the entries priced in another currency than theirs. */
function ceilingPlans(ctx: WorkspaceContext, rows: readonly BillableRow[]): { plans: CeilingPlan[]; foreign: { projectId: string; entryIds: string[] }[] } {
  const plans: CeilingPlan[] = [];
  const foreign: { projectId: string; entryIds: string[] }[] = [];
  for (const projectId of new Set(rows.map((r) => r.project_id))) {
    const project = ctx.store.db
      .prepare('SELECT id, currency, billing_method, ceiling_minor FROM project WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, projectId) as CeilingProject;
    const ceilingMinor = ceilingMinorOf(ctx, project);
    if (ceilingMinor === null) continue;
    const own = rows.filter((r) => r.project_id === projectId);
    const otherwise = own.filter((r) => r.rate_currency !== project.currency).map((r) => r.id);
    if (otherwise.length > 0) foreign.push({ projectId, entryIds: otherwise });
    const billedMinor = ceilingBilled(ctx, project).billedMinor;
    const restMinor = Math.max(0, ceilingMinor - billedMinor);
    const selectedMinor = own.filter((r) => r.rate_currency === project.currency).reduce((sum, r) => sum + valueOf(ctx, r), 0);
    plans.push({ projectId, currency: project.currency, ceilingMinor, billedMinor, restMinor, selectedMinor, overMinor: Math.max(0, selectedMinor - restMinor) });
  }
  return { plans, foreign };
}

/**
 * The entries that stay in the pile. `hold`: what does not fit under each ceiling, oldest first, whole entries only.
 * `cut`: the hours of a project with nothing left; there is no part of them to bill, and a line of 0.00 would write
 * them off for good, so an addition agreed later could not bill them.
 */
function heldBack(ctx: WorkspaceContext, rows: readonly BillableRow[], plans: readonly CeilingPlan[], mode: string): string[] {
  const held: string[] = [];
  for (const plan of plans) {
    if (mode === 'warn' || plan.overMinor === 0 || (mode === 'cut' && plan.restMinor > 0)) continue;
    let left = plan.restMinor;
    let full = false;
    const own = rows.filter((r) => r.project_id === plan.projectId).sort((a, b) => (a.started_at === b.started_at ? (a.id < b.id ? -1 : 1) : a.started_at < b.started_at ? -1 : 1));
    for (const row of own) {
      const value = valueOf(ctx, row);
      full ||= value > left;
      if (full) held.push(row.id);
      else left -= value;
    }
  }
  return held;
}

/** The statuses an hour may be billed from (e2): approved, and locked unless the book says otherwise. */
function billableStatuses(ctx: WorkspaceContext): string[] {
  return getSetting<string>(ctx, 'billing.locked_time') === 'not_billable' ? ['approved'] : ['approved', 'locked'];
}

export interface EligibilityFilter {
  contactId?: string;
  projectId?: string;
  /** Inclusive Swiss day the selection starts on (pj-bill-period). */
  from?: string;
  /** Inclusive Swiss day the selection ends on. */
  through?: string;
  ids?: readonly string[];
}

/**
 * THE ELIGIBILITY CHOKEPOINT (D239 P0), the one place the predicate lives. Every eligible entry is billable, on no
 * invoice line, `approved` or `locked`, in THIS tenant, on a project billed by the hour, and not covered by a
 * running Mandat. Day cuts are Swiss days (`time.zone`): `through` takes the whole local day.
 */
export function eligibleEntries(ctx: WorkspaceContext, filter: EligibilityFilter): BillableRow[] {
  const statuses = billableStatuses(ctx);
  const clauses = [
    'te.workspace_id = ?',
    `te.status IN (${statuses.map(() => '?').join(', ')})`,
    'te.billable = 1',
    'te.invoice_line_id IS NULL',
    'te.minutes IS NOT NULL',
  ];
  const params: (string | number)[] = [ctx.workspaceId, ...statuses];
  // pj-proj-fixed-fee, pj-proj-internal: a fixed-fee or not-billable project's hours count for budget and margin
  // and never reach an hours line. NULL (every project from before) reads as hourly.
  if (hasColumn(ctx, 'project', 'billing_method')) {
    clauses.push("COALESCE(p.billing_method, 'hourly') = 'hourly'");
  }
  if (filter.contactId !== undefined) {
    clauses.push('p.contact_id = ?');
    params.push(filter.contactId);
  }
  if (filter.projectId !== undefined) {
    clauses.push('te.project_id = ?');
    params.push(filter.projectId);
  }
  if (filter.from !== undefined) {
    clauses.push('te.started_at >= ?');
    params.push(dayStartUtc(ctx, filter.from));
  }
  if (filter.through !== undefined) {
    clauses.push('te.started_at < ?');
    params.push(throughDayUtc(ctx, filter.through));
  }
  if (filter.ids !== undefined) {
    if (filter.ids.length === 0) return [];
    clauses.push(`te.id IN (${filter.ids.map(() => '?').join(', ')})`);
    params.push(...filter.ids);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT te.*, p.contact_id AS project_contact_id, p.name AS project_name, ph.name AS phase_name
         FROM time_entry te
         JOIN project p ON p.id = te.project_id AND p.workspace_id = te.workspace_id
         LEFT JOIN project_phase ph ON ph.id = te.phase_id AND ph.workspace_id = te.workspace_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY p.contact_id, te.project_id, te.phase_id, te.started_at, te.id`,
    )
    .all(...params) as BillableRow[];
  // D234 W0 (B04 US-B04.12): the Mandat clause. Time a running Mandat covers is the Mandat's to bill.
  const covered = mandateCoverage(ctx);
  return rows.filter((row) => !covered(row));
}

/** One entry's value in Rappen (round-once, P2): B01's `billedMinutesOf` (the billable split, then the rounding
 *  setting, once per entry) at the snapshotted rate, identical to B01's `time_list` figure by construction. */
function valueOf(ctx: WorkspaceContext, row: BillableRow): number {
  return entryValueMinor(billedMinutesOf(ctx, row), row.rate_minor);
}

/** Travel written on an entry (pj-te-travel). An invoice from hours has no line for it, so the answer says what it leaves out. */
export interface TravelLeftOut {
  minutes: number;
  km: number;
  /** As typed on the entries, which name no currency for it. Null over hours of two currencies: never one sum. */
  costMinor: number | null;
  entryIds: string[];
}

function travelLeftOut(rows: readonly BillableRow[]): TravelLeftOut | null {
  const out = { minutes: 0, km: 0, costMinor: 0, entryIds: [] as string[] };
  const currencies = new Set<string>();
  for (const row of rows) {
    const [minutes, km, cost] = [row.travel_minutes ?? 0, row.travel_km ?? 0, row.travel_cost_minor ?? 0];
    if (minutes === 0 && km === 0 && cost === 0) continue;
    out.minutes += minutes;
    out.km += km;
    out.costMinor += cost;
    if (cost !== 0) currencies.add(row.rate_currency);
    out.entryIds.push(row.id);
  }
  return out.entryIds.length === 0 ? null : { ...out, costMinor: currencies.size > 1 ? null : out.costMinor };
}

/** One total per currency, never a sum across currencies (pj-bill-currency). */
function totalsByCurrency(items: readonly { currency: string | null; value: number }[]): { currency: string | null; totalRappen: number }[] {
  const map = new Map<string, { currency: string | null; totalRappen: number }>();
  for (const it of items) {
    const k = it.currency ?? '';
    const t = map.get(k) ?? { currency: it.currency, totalRappen: 0 };
    t.totalRappen += it.value;
    map.set(k, t);
  }
  return [...map.values()];
}

/** The single-currency total, or null when the pile holds more than one currency (never add CHF and EUR). */
function singleTotal(totals: readonly { totalRappen: number }[]): number | null {
  if (totals.length === 0) return 0;
  return totals.length === 1 ? (totals[0] as { totalRappen: number }).totalRappen : null;
}

// --- US-B02.1: the unbilled preview ------------------------------------------------------------------

export interface UnbilledPreviewInput {
  contactId?: string;
  projectId?: string;
  fromDate?: string;
  throughDate?: string;
  groupBy?: string;
}

/**
 * US-B02.1: the billable pile, grouped contact -> project -> phase, each entry valued round-once and every
 * subtotal an integer sum. A pure read (P1). `totals` holds one total per currency; `totalRappen` is that total
 * when one currency is present, else null (pj-bill-currency).
 */
export function unbilledPreview(ctx: WorkspaceContext, input: UnbilledPreviewInput = {}): Result {
  if (input.groupBy !== undefined && !isGroupBy(input.groupBy)) {
    return err('invalid_input', { field: 'groupBy', known: BILLING_GROUP_BY });
  }
  if (input.fromDate !== undefined && !isDay(input.fromDate)) return err('invalid_input', { field: 'fromDate' });
  if (input.throughDate !== undefined && !isDay(input.throughDate)) return err('invalid_input', { field: 'throughDate' });
  const rows = eligibleEntries(ctx, {
    ...(input.contactId !== undefined ? { contactId: input.contactId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.fromDate !== undefined ? { from: input.fromDate } : {}),
    ...(input.throughDate !== undefined ? { through: input.throughDate } : {}),
  });

  interface PreviewEntry { id: string; startedAt: string; day: string; userId: string; itemId: string | null; minutes: number; billedMinutes: number; notes: string | null; status: string; valueRappen: number; travel?: Omit<TravelLeftOut, 'entryIds'> }
  interface PhaseGroup { phaseId: string | null; entries: PreviewEntry[]; subtotalRappen: number }
  interface ProjectGroup { projectId: string; currency: string; phases: Map<string, PhaseGroup>; subtotalRappen: number }
  interface ContactGroup { contactId: string | null; projects: Map<string, ProjectGroup>; values: { currency: string; value: number }[] }

  const contacts = new Map<string, ContactGroup>();
  const all: { currency: string; value: number }[] = [];

  for (const row of rows) {
    const value = valueOf(ctx, row);
    all.push({ currency: row.rate_currency, value });
    const cKey = row.project_contact_id ?? '__nogroup__';
    let c = contacts.get(cKey);
    if (c === undefined) {
      c = { contactId: row.project_contact_id, projects: new Map(), values: [] };
      contacts.set(cKey, c);
    }
    c.values.push({ currency: row.rate_currency, value });
    // A project keeps one currency per group; an entry priced in another currency gets its own project group key.
    const pKey = `${row.project_id}|${row.rate_currency}`;
    let p = c.projects.get(pKey);
    if (p === undefined) {
      p = { projectId: row.project_id, currency: row.rate_currency, phases: new Map(), subtotalRappen: 0 };
      c.projects.set(pKey, p);
    }
    p.subtotalRappen += value;
    const phKey = row.phase_id ?? '__nogroup__';
    let ph = p.phases.get(phKey);
    if (ph === undefined) {
      ph = { phaseId: row.phase_id, entries: [], subtotalRappen: 0 };
      p.phases.set(phKey, ph);
    }
    ph.subtotalRappen += value;
    const travel = travelLeftOut([row]);
    ph.entries.push({
      id: row.id,
      startedAt: row.started_at,
      day: workDayOf(ctx, row.started_at),
      userId: row.user_id,
      itemId: row.item_id ?? null,
      minutes: row.minutes as number,
      billedMinutes: billedMinutesOf(ctx, row),
      notes: row.notes,
      status: row.status,
      valueRappen: value,
      ...(travel !== null ? { travel: { minutes: travel.minutes, km: travel.km, costMinor: travel.costMinor } } : {}),
    });
  }

  const groups = [...contacts.values()].map((c) => {
    const totals = totalsByCurrency(c.values);
    return {
      contactId: c.contactId,
      currency: totals.length === 1 ? (totals[0] as { currency: string | null }).currency : null,
      totals,
      subtotalRappen: singleTotal(totals),
      projects: [...c.projects.values()].map((p) => ({
        projectId: p.projectId,
        currency: p.currency,
        subtotalRappen: p.subtotalRappen,
        phases: [...p.phases.values()].map((ph) => ({ phaseId: ph.phaseId, subtotalRappen: ph.subtotalRappen, entries: ph.entries })),
      })),
    };
  });
  const totals = totalsByCurrency(all);
  // D239 P3 (pj-exp-rebill): the billable expenses of the same pile, each priced once with the mark-up.
  const expenses = openRebillItems(ctx, {
    ...(input.contactId !== undefined ? { contactId: input.contactId } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.fromDate !== undefined ? { from: input.fromDate } : {}),
    ...(input.throughDate !== undefined ? { through: input.throughDate } : {}),
  }).map((item) => ({ ...item, priceMinor: item.sale?.noPrice === undefined ? rebillPriceOf(ctx, item).totalMinor : null }));
  const expenseTotals = totalsByCurrency(expenses.flatMap((x) => (x.priceMinor === null ? [] : [{ currency: x.currency, value: x.priceMinor }])));
  const travelNotBilled = travelLeftOut(rows);
  const overlaps = overlapPairs(ctx, rows);
  const { plans: ceilings, foreign: ceilingForeign } = ceilingPlans(ctx, rows);
  const ceilingMode = getSetting<string>(ctx, 'billing.project_ceiling');
  const heldEntryIds = heldBack(ctx, rows, ceilings, ceilingMode);
  return ok({
    groups,
    totals,
    totalRappen: singleTotal(totals),
    entryCount: rows.length,
    expenses,
    expenseTotals,
    ...(travelNotBilled !== null ? { travelNotBilled } : {}),
    ...(overlaps.length > 0 ? { overlaps } : {}),
    ...(ceilings.length > 0 ? { ceilings, ceilingMode } : {}),
    ...(heldEntryIds.length > 0 ? { heldEntryIds } : {}),
    ...(ceilingForeign.length > 0 ? { ceilingForeign } : {}),
    drafts: draftsHoldingHours(ctx, input.contactId),
    credited: creditNotesHoldingHours(ctx, input.contactId),
  });
}

interface DraftHolding {
  invoiceId: string;
  contactId: string | null;
  currency: string;
  entryCount: number;
  valueRappen: number;
  /** US-B02.36: goods on the draft and what their lines bill, when there are any. */
  expenseCount?: number;
  expenseRappen?: number;
}

/**
 * US-B02.12 (pj-bill-release-ui): the DRAFT invoices that hold hours, so the person can give them back by hand.
 * One row per draft: its number (null while a draft), contact, the count and the integer sum of its entries.
 */
function draftsHoldingHours(ctx: WorkspaceContext, contactId?: string): DraftHolding[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT d.id AS invoiceId, d.contact_id AS contactId, d.currency AS currency, te.minutes, te.billable_minutes_value AS bm, te.rate_minor
         FROM document d
         JOIN document_line dl ON dl.document_id = d.id AND dl.workspace_id = d.workspace_id
         JOIN time_entry te ON te.invoice_line_id = dl.id AND te.workspace_id = dl.workspace_id
        WHERE d.workspace_id = ? AND d.type = 'invoice' AND d.status = 'draft' AND te.status = 'billed'
          AND NOT ${mandateDocSql('d.workspace_id', 'd.id')}
          ${contactId !== undefined ? 'AND d.contact_id = ?' : ''}
        ORDER BY d.created_at, d.id`.replace('te.billable_minutes_value AS bm', hasColumn(ctx, 'time_entry', 'billable_minutes') ? 'te.billable_minutes AS bm' : 'NULL AS bm'),
    )
    .all(ctx.workspaceId, ...(contactId !== undefined ? [contactId] : [])) as { invoiceId: string; contactId: string | null; currency: string; minutes: number | null; bm: number | null; rate_minor: number }[];
  const byDoc = new Map<string, DraftHolding>();
  for (const r of rows) {
    let d = byDoc.get(r.invoiceId);
    if (d === undefined) {
      d = { invoiceId: r.invoiceId, contactId: r.contactId, currency: r.currency, entryCount: 0, valueRappen: 0 };
      byDoc.set(r.invoiceId, d);
    }
    d.entryCount += 1;
    d.valueRappen += entryValueMinor(billedMinutesOf(ctx, { minutes: r.minutes, billable_minutes: r.bm }), r.rate_minor);
  }
  const goods = ctx.store.db
    .prepare(
      `SELECT d.id AS invoiceId, d.contact_id AS contactId, d.currency AS currency, COUNT(*) AS n, SUM(dl.line_total_minor) AS total
         FROM stock_movement_billing b
         JOIN document_line dl ON dl.id = b.invoice_line_id AND dl.workspace_id = b.workspace_id
         JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
        WHERE b.workspace_id = ? AND b.released_at IS NULL AND d.status = 'draft' ${contactId !== undefined ? 'AND d.contact_id = ?' : ''}
        GROUP BY d.id ORDER BY d.created_at, d.id`,
    )
    .all(ctx.workspaceId, ...(contactId !== undefined ? [contactId] : [])) as { invoiceId: string; contactId: string | null; currency: string; n: number; total: number }[];
  for (const g of goods) {
    const d = byDoc.get(g.invoiceId) ?? { invoiceId: g.invoiceId, contactId: g.contactId, currency: g.currency, entryCount: 0, valueRappen: 0 };
    byDoc.set(g.invoiceId, { ...d, expenseCount: g.n, expenseRappen: g.total });
  }
  return [...byDoc.values()];
}

// --- the line's account and VAT code (D239 P1) -------------------------------------------------------

interface ItemFacts { revenue_account_id: string | null; default_tax_code: string | null; name: string | null }
interface AccountFacts { id: string; number: string; vat_code_default: string | null }

/** The resolution context for one generation: caches the reads every entry repeats. */
interface Resolver {
  item(id: string): ItemFacts | undefined;
  accountById(id: string): AccountFacts | undefined;
  hoursAccount: AccountFacts | undefined;
  defaultAccount: AccountFacts | undefined;
  /** By the day of the hour, the expense or the fee: a book can enter or leave the MWST between the work and its invoice. */
  registeredOn(day: string): boolean;
  codeOn(code: string | null, day: string): string | null;
  /** Whether a VAT method governs the day. */
  vatOn(day: string): boolean;
  abroad: boolean;
  abroadCode: string | null;
  rateOf(code: string, day: string): Result;
}

function accountByNumberFacts(ctx: WorkspaceContext, number: string, requireIncome: boolean): AccountFacts | undefined {
  const row = ctx.store.db
    .prepare('SELECT id, number, vat_code_default, type, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as (AccountFacts & { type: string; archived: number }) | undefined;
  if (row === undefined || row.archived !== 0) return undefined;
  if (requireIncome && (row.type !== 'income' || !number.startsWith('3'))) return undefined;
  return { id: row.id, number: row.number, vat_code_default: row.vat_code_default };
}

function makeResolver(ctx: WorkspaceContext, contactId: string): Resolver {
  const items = new Map<string, ItemFacts | undefined>();
  const accounts = new Map<string, AccountFacts | undefined>();
  const rates = new Map<string, Result>();
  const contact = ctx.store.db
    .prepare('SELECT address_country FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { address_country: string | null } | undefined;
  const country = (contact?.address_country ?? '').trim().toUpperCase();
  const abroad = country.length > 0 && !SWISS_VAT_TERRITORY.has(country) && getSetting<string>(ctx, 'billing.foreign_customer_vat') === 'export_code';
  const abroadRow = ctx.store.db
    .prepare('SELECT code FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, ABROAD_CODE) as { code: string } | undefined;
  return {
    item(id) {
      if (!items.has(id)) {
        items.set(
          id,
          ctx.store.db
            .prepare('SELECT revenue_account_id, default_tax_code, name FROM item WHERE workspace_id = ? AND id = ?')
            .get(ctx.workspaceId, id) as ItemFacts | undefined,
        );
      }
      return items.get(id);
    },
    accountById(id) {
      if (!accounts.has(id)) {
        accounts.set(
          id,
          ctx.store.db
            .prepare('SELECT id, number, vat_code_default FROM account WHERE workspace_id = ? AND id = ? AND archived = 0')
            .get(ctx.workspaceId, id) as AccountFacts | undefined,
        );
      }
      return accounts.get(id);
    },
    hoursAccount: accountByNumberFacts(ctx, getSetting<string>(ctx, 'billing.time_revenue_account'), true),
    defaultAccount: accountByNumberFacts(ctx, getSetting<string>(ctx, 'invoices.default_revenue_account'), false),
    registeredOn: (day) => isVatRegisteredBook(ctx, day),
    codeOn: (code, day) => vatCodeOfTheDay(ctx, code, day),
    vatOn: (day) => methodOn(ctx, day).method !== 'none',
    abroad,
    abroadCode: abroadRow?.code ?? null,
    rateOf(code, day) {
      const key = `${code}|${day}`;
      let r = rates.get(key);
      if (r === undefined) {
        r = resolveTax(ctx, { taxCode: code, supplyDate: day });
        rates.set(key, r);
      }
      return r;
    },
  };
}

interface LineFacts {
  itemId: string | null;
  /** The account B02 stamps on the line when it has no item (null: A11's default applies). */
  overrideAccountId: string | null;
  accountNumber: string | null;
  taxCode: string | null;
}

/** pj-acct-revenue, pj-acct-vat-line, pj-acct-vat-place: one entry's account and its code on the day of the work. */
function lineFactsOf(r: Resolver, row: { item_id?: string | null }, day: string): LineFacts {
  const itemId = typeof row.item_id === 'string' && row.item_id.length > 0 ? row.item_id : null;
  const item = itemId === null ? undefined : r.item(itemId);
  let account: AccountFacts | undefined;
  let overrideAccountId: string | null = null;
  if (item?.revenue_account_id != null) account = r.accountById(item.revenue_account_id);
  if (account === undefined && r.hoursAccount !== undefined) {
    account = r.hoursAccount;
    overrideAccountId = r.hoursAccount.id;
  }
  if (account === undefined) account = r.defaultAccount;
  let taxCode: string | null = hasTaxCode(item?.default_tax_code) ? (item?.default_tax_code as string) : (account?.vat_code_default ?? null);
  if (!hasTaxCode(taxCode)) taxCode = null;
  if (r.abroad && r.registeredOn(day) && r.abroadCode !== null) taxCode = r.abroadCode;
  taxCode = r.codeOn(taxCode, day);
  return { itemId: item === undefined ? null : itemId, overrideAccountId, accountNumber: account?.number ?? null, taxCode };
}

// --- line words (pj-bill-text, pj-bill-lang) ---------------------------------------------------------

type LineLang = 'de' | 'fr' | 'it' | 'en';

const WORDS: Record<LineLang, { work: string; unit: string; at: string; ref: string; fee: string; rest: string; project: string; ceiling: string; notBilled: string }> = {
  de: { work: 'Arbeitszeit', unit: 'Std.', at: 'à', ref: 'Ihre Referenz', fee: 'Pauschalhonorar', rest: 'Resthonorar', project: 'Projekt', ceiling: 'Kostendach', notBilled: 'nicht verrechnet' },
  fr: { work: 'Temps de travail', unit: 'h', at: 'à', ref: 'Votre référence', fee: 'Honoraires forfaitaires', rest: 'Solde des honoraires', project: 'Projet', ceiling: 'Plafond convenu', notBilled: 'non facturé' },
  it: { work: 'Tempo di lavoro', unit: 'ore', at: 'a', ref: 'Vostro riferimento', fee: 'Onorario forfettario', rest: 'Saldo onorario', project: 'Progetto', ceiling: 'Tetto massimo', notBilled: 'non fatturato' },
  en: { work: 'Working time', unit: 'h', at: 'at', ref: 'Your reference', fee: 'Fixed fee', rest: 'Remaining fee', project: 'Project', ceiling: 'Agreed ceiling', notBilled: 'not billed' },
};

function lineLangOf(ctx: WorkspaceContext, contactId: string): LineLang {
  if (getSetting<string>(ctx, 'billing.line_language') !== 'customer') return 'de';
  const row = ctx.store.db.prepare('SELECT lang FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) as
    | { lang: string | null }
    | undefined;
  const lang = (row?.lang ?? '').slice(0, 2).toLowerCase();
  return lang === 'fr' || lang === 'it' || lang === 'en' ? lang : 'de';
}

const LOCALE: Record<LineLang, string> = { de: 'de-CH', fr: 'fr-CH', it: 'it-CH', en: 'en-GB' };

function hoursText(minutes: number, lang: LineLang): string {
  return (minutes / 60).toLocaleString(LOCALE[lang], { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function moneyText(minor: number, currency: string, lang: LineLang): string {
  return `${currency} ${(minor / 100).toLocaleString(LOCALE[lang], { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function swissDate(day: string): string {
  return `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;
}

// --- US-B02.2: generate a draft invoice --------------------------------------------------------------

export interface GenerateInvoiceInput {
  contactId?: string;
  timeEntryIds?: unknown;
  /** pj-bill-period: `all_open` bills every eligible entry of the contact (optionally one project, a period). */
  selection?: string;
  projectId?: string;
  /** D239 P3: billable expenses to bill with the hours, `{ source, id }` each (all_open takes every open one). */
  rebill?: unknown;
  groupBy?: string;
  fromDate?: string;
  throughDate?: string;
  /** US-B02.35: another answer to a Kostendach than `billing.project_ceiling` for this one draft, with its reason. */
  ceilingMode?: string;
  ceilingReason?: string;
  actor?: string;
  /** D343: why a blocked, paused or no longer active customer is billed (audited). */
  overrideReason?: string;
  idempotencyKey?: string;
}

interface LineGroup {
  key: string;
  projectId: string;
  projectName: string;
  phaseName: string | null;
  itemName: string | null;
  facts: LineFacts;
  rates: Set<number>;
  firstDay: string;
  lastDay: string;
  entryIds: string[];
  notes: string[];
  valueRappen: number;
  workedMinutes: number;
  billedMinutes: number;
}

/** The grouping key: the project always (pj-bill-group-merge), then the chosen dimension. */
function dimensionOf(groupBy: BillingGroupBy, row: BillableRow, day: string): string {
  switch (groupBy) {
    case 'entry':
      return `e:${row.id}`;
    case 'phase':
      return `ph:${row.phase_id ?? ''}`;
    case 'activity':
      return `a:${row.item_id ?? ''}`;
    case 'person':
      return `u:${row.user_id}`;
    case 'day':
      return `d:${day}`;
    case 'project':
    default:
      return 'p';
  }
}

/**
 * US-B02.2: turn a selection of eligible entries into an A11 invoice DRAFT and claim the entries in the SAME
 * transaction. Delegates to A10 `createDocument` (P3). Idempotent on `idempotencyKey`. Every refusal is
 * pre-checked before any write (TX-atomic).
 */
export function generateInvoice(ctx: WorkspaceContext, input: GenerateInvoiceInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'billing_generate_invoice');
    if (replay !== undefined) return replay;
  }

  if (typeof input.contactId !== 'string' || input.contactId.length === 0) {
    return err('invalid_input', { field: 'contactId' });
  }
  if (input.groupBy !== undefined && !isGroupBy(input.groupBy)) {
    return err('invalid_input', { field: 'groupBy', known: BILLING_GROUP_BY });
  }
  const configured = getSetting<string>(ctx, 'billing.group_by');
  const groupBy: BillingGroupBy = isGroupBy(input.groupBy) ? input.groupBy : isGroupBy(configured) ? configured : 'project';
  if (input.fromDate !== undefined && !isDay(input.fromDate)) return err('invalid_input', { field: 'fromDate' });
  if (input.throughDate !== undefined && !isDay(input.throughDate)) return err('invalid_input', { field: 'throughDate' });
  const contactId = input.contactId;
  const ceilingDefault = getSetting<string>(ctx, 'billing.project_ceiling') as ProjectCeilingMode;
  if (input.ceilingMode !== undefined && !(PROJECT_CEILING_MODES as readonly string[]).includes(input.ceilingMode)) {
    return err('invalid_input', { field: 'ceilingMode', known: PROJECT_CEILING_MODES });
  }
  const ceilingMode = (input.ceilingMode ?? ceilingDefault) as ProjectCeilingMode;
  const ceilingReason = typeof input.ceilingReason === 'string' ? input.ceilingReason.trim() : '';
  if (ceilingMode !== ceilingDefault && ceilingReason.length === 0) {
    return err('invalid_input', { field: 'ceilingReason', reason: 'another answer than billing.project_ceiling needs a reason' });
  }
  // The setting is a person's (humanOnly), so its answer for one invoice is too.
  if (ceilingMode !== ceilingDefault && isGovernedSeat(ctx.store, ctx.actor)) {
    return err('human_only', { field: 'ceilingMode', reason: 'only a person answers a Kostendach differently than billing.project_ceiling; propose it to them' });
  }

  // §H-TENANT: the debtor must be THIS tenant's contact.
  const contact = ctx.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) as
    | { id: string }
    | undefined;
  if (contact === undefined) return err('invalid_reference', { field: 'contactId', contactId });

  let ids: string[];
  if (input.selection !== undefined) {
    if (input.selection !== 'all_open') return err('invalid_input', { field: 'selection', known: ['all_open'] });
    if (input.timeEntryIds !== undefined) return err('invalid_input', { field: 'timeEntryIds', reason: 'name entries or selection all_open, not both' });
    ids = eligibleEntries(ctx, {
      contactId,
      ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}),
      ...(input.fromDate !== undefined ? { from: input.fromDate } : {}),
      ...(input.throughDate !== undefined ? { through: input.throughDate } : {}),
    }).map((r) => r.id);
  } else if (input.timeEntryIds === undefined && input.rebill !== undefined) {
    ids = [];
  } else {
    if (!Array.isArray(input.timeEntryIds) || input.timeEntryIds.some((e) => typeof e !== 'string' || e.length === 0)) {
      return err('invalid_input', { field: 'timeEntryIds' });
    }
    ids = [...new Set(input.timeEntryIds as string[])];
  }
  // D239 P3: the expenses this draft takes (named, or every open one of the contact under all_open).
  let rebillItems: RebillItem[] = [];
  if (input.rebill !== undefined) {
    if (!Array.isArray(input.rebill) || input.rebill.some((r) => typeof r?.source !== 'string' || typeof r?.id !== 'string')) {
      return err('invalid_input', { field: 'rebill' });
    }
    const wanted = input.rebill as { source: string; id: string }[];
    const missing: { source: string; id: string }[] = [];
    for (const w of wanted) {
      const src = rebillSource(w.source);
      const found = src?.list(ctx, { ids: [w.id] }).find((x) => x.id === w.id);
      if (found === undefined) missing.push(w);
      else rebillItems.push({ ...found, source: w.source });
    }
    if (missing.length > 0) return err('expense_not_billable', { items: missing });
  } else if (input.selection === 'all_open') {
    rebillItems = openRebillItems(ctx, {
      contactId,
      ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}),
      ...(input.fromDate !== undefined ? { from: input.fromDate } : {}),
      ...(input.throughDate !== undefined ? { through: input.throughDate } : {}),
    });
  }
  if (ids.length === 0 && rebillItems.length === 0) return err('empty_selection');
  const foreignExpense = rebillItems.filter((x) => x.contactId !== contactId).map((x) => ({ source: x.source, id: x.id }));
  if (foreignExpense.length > 0) return err('mixed_contacts', { items: foreignExpense, contactId });

  // US-B02.36: goods without a sale price are named, never billed at a guess.
  const unpriced = rebillItems.filter((x) => x.sale?.noPrice !== undefined);
  if (unpriced.length > 0) {
    return err('goods_without_price', { items: unpriced.map((x) => ({ source: x.source, id: x.id, itemId: x.sale?.itemId, name: x.description, reason: x.sale?.noPrice })) });
  }

  const eligible = eligibleEntries(ctx, { ids });
  const eligibleById = new Map(eligible.map((r) => [r.id, r]));
  const alreadyBilled: string[] = [];
  const notFound: string[] = [];
  const notEligible: string[] = [];
  for (const id of ids) {
    if (eligibleById.has(id)) continue;
    const raw = ctx.store.db
      .prepare('SELECT status, billable, invoice_line_id FROM time_entry WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, id) as { status: string; billable: number; invoice_line_id: string | null } | undefined;
    if (raw === undefined) notFound.push(id);
    else if (raw.status === 'billed' || raw.invoice_line_id !== null) alreadyBilled.push(id);
    else notEligible.push(id);
  }
  if (alreadyBilled.length > 0) return err('already_billed', { entryIds: alreadyBilled });
  if (notFound.length > 0) return err('entry_not_found', { entryIds: notFound });
  if (notEligible.length > 0) return err('not_billable', { entryIds: notEligible });

  const selected = ids.map((id) => eligibleById.get(id) as BillableRow);

  const mixed = selected.filter((r) => r.project_contact_id !== contactId).map((r) => r.id);
  if (mixed.length > 0) return err('mixed_contacts', { entryIds: mixed, contactId });

  const currencies = [...new Set([...selected.map((r) => r.rate_currency), ...rebillItems.map((x) => x.currency)])];
  if (currencies.length > 1) return err('currency_mismatch', { entryIds: selected.map((r) => r.id), currencies });
  const currency = currencies[0] as string;

  // US-B02.35: the Kostendach of each project in the selection. `warn` holds nothing against it and only says so.
  const { plans, foreign } = ceilingPlans(ctx, selected);
  if (foreign.length > 0 && ceilingMode !== 'warn') {
    return err('ceiling_other_currency', { entryIds: foreign.flatMap((f) => f.entryIds), reason: 'these hours are priced in another currency than the Kostendach of their project, so it cannot be held' });
  }
  const over = plans.filter((plan) => plan.overMinor > 0);
  const heldEntryIds = heldBack(ctx, selected, over, ceilingMode);
  const rows = heldEntryIds.length === 0 ? selected : selected.filter((r) => !heldEntryIds.includes(r.id));
  const cut = ceilingMode === 'cut' ? over.filter((plan) => plan.restMinor > 0) : [];
  if (heldEntryIds.length > 0 && rows.length === 0 && rebillItems.length === 0) {
    return err('ceiling_reached', {
      ceilings: over,
      wayOut: ['project_addition_add', 'ceilingMode'],
      message: 'Das Kostendach ist verrechnet. Erfasse einen Nachtrag, wenn mehr vereinbart ist, oder setze die Stunden auf nicht verrechenbar.',
    });
  }

  // Resolve each entry's account and code, and the VAT rate of its own day (pj-bill-supply: VAT at the time of the
  // work). A registered book never bills an hour without a code (pj-acct-vat-missing). All before any write.
  const resolver = makeResolver(ctx, contactId);
  const style = getSetting<string>(ctx, 'billing.line_style') === 'lump' ? 'lump' : 'hours_rate';
  const withNotes = getSetting<string>(ctx, 'billing.line_notes') === 'on';
  const lang = lineLangOf(ctx, contactId);
  const missing: string[] = [];
  const groupMap = new Map<string, LineGroup>();
  const order: string[] = [];
  let totalRappen = 0;
  for (const row of rows) {
    const day = workDayOf(ctx, row.started_at);
    const facts = lineFactsOf(resolver, row, day);
    if (facts.taxCode === null && resolver.registeredOn(day)) {
      missing.push(row.id);
      continue;
    }
    let rateBp = 'none';
    if (facts.taxCode !== null) {
      const resolved = resolver.rateOf(facts.taxCode, day);
      if (!resolved.ok) return resolved;
      rateBp = String((resolved as unknown as { rateBp: number }).rateBp);
    }
    const value = valueOf(ctx, row);
    totalRappen += value;
    const key = [
      row.project_id,
      dimensionOf(groupBy, row, day),
      facts.itemId ?? '',
      facts.overrideAccountId ?? facts.accountNumber ?? '',
      facts.taxCode ?? '',
      rateBp,
      style === 'hours_rate' ? String(row.rate_minor) : '',
    ].join('|');
    let g = groupMap.get(key);
    if (g === undefined) {
      const item = facts.itemId === null ? undefined : resolver.item(facts.itemId);
      g = {
        key,
        projectId: row.project_id,
        projectName: row.project_name,
        phaseName: row.phase_name,
        itemName: item?.name ?? null,
        facts,
        rates: new Set(),
        firstDay: day,
        lastDay: day,
        entryIds: [],
        notes: [],
        valueRappen: 0,
        workedMinutes: 0,
        billedMinutes: 0,
      };
      groupMap.set(key, g);
      order.push(key);
    }
    g.rates.add(row.rate_minor);
    if (day < g.firstDay) g.firstDay = day;
    if (day > g.lastDay) g.lastDay = day;
    g.entryIds.push(row.id);
    if (typeof row.notes === 'string' && row.notes.trim().length > 0) g.notes.push(row.notes.trim());
    g.valueRappen += value;
    g.workedMinutes += row.minutes ?? 0;
    g.billedMinutes += billedMinutesOf(ctx, row);
  }
  if (missing.length > 0) {
    return err('vat_code_missing', {
      entryIds: missing,
      account: resolver.hoursAccount?.number ?? resolver.defaultAccount?.number ?? null,
      reason: 'a VAT-registered book bills hours only with a VAT code: give the activity or the revenue account a default code',
    });
  }
  const lineGroups = order.map((k) => groupMap.get(k) as LineGroup);

  // D239 P3: each expense one line, priced once, coded with its project's hours (Art. 24 Abs. 1) or at its
  // purchase rate, a pass-through item without VAT. A registered book never bills a taxable expense uncoded.
  const vatMode = getSetting<string>(ctx, 'billing.expense_vat_code');
  const notTaxable = ctx.store.db.prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND code = 'none'").get(ctx.workspaceId) as { code: string } | undefined;
  interface ExpenseLine { item: RebillItem; quantityMilli: number; unitPriceMinor: number; totalMinor: number; taxCode: string | null; overrideAccountId: string | null }
  const expenseLines: ExpenseLine[] = [];
  const uncoded: { source: string; id: string }[] = [];
  for (const item of rebillItems) {
    const priced = rebillPriceOf(ctx, item);
    const baseFacts = lineFactsOf(resolver, {}, item.day);
    let taxCode: string | null;
    if (item.passThrough) taxCode = notTaxable?.code ?? null;
    else if (item.sale !== undefined) {
      // A supply of its own (MWSTG Art. 19 Abs. 1), not a cost of the hours: the article's code, on the day it was taken.
      taxCode = resolver.codeOn(item.sale.taxCode, item.day);
      if (taxCode === null && resolver.registeredOn(item.day)) uncoded.push({ source: item.source, id: item.id });
    } else {
      // The code of the project's hours, of hours from the same side of a change into or out of the MWST.
      const withHours = lineGroups.find((g) => g.projectId === item.projectId && resolver.vatOn(g.firstDay) === resolver.vatOn(item.day))?.facts.taxCode ?? baseFacts.taxCode;
      taxCode = vatMode === 'purchase_rate' ? (outputCodeAtPurchaseRate(ctx, item.purchaseTaxCode) ?? withHours) : withHours;
      if (resolver.abroad && resolver.registeredOn(item.day) && resolver.abroadCode !== null) taxCode = resolver.abroadCode;
      taxCode = resolver.codeOn(taxCode, item.day);
      if (taxCode === null && resolver.registeredOn(item.day)) uncoded.push({ source: item.source, id: item.id });
    }
    if (taxCode !== null) {
      const resolved = resolver.rateOf(taxCode, item.day);
      if (!resolved.ok) return resolved;
    }
    // A11 books an article's line on the article's revenue account.
    expenseLines.push({ item, ...priced, taxCode, overrideAccountId: item.sale === undefined ? baseFacts.overrideAccountId : null });
    totalRappen += priced.totalMinor;
  }
  if (uncoded.length > 0) {
    return err('vat_code_missing', { items: uncoded, reason: 'a VAT-registered book rebills an expense only with a VAT code' });
  }

  // pj-proj-reference: the customers' order numbers of the billed projects, when the book prints them.
  const refs: string[] = [];
  if (getSetting<string>(ctx, 'billing.customer_reference') === 'on' && hasColumn(ctx, 'project', 'customer_reference')) {
    for (const projectId of new Set(lineGroups.map((g) => g.projectId))) {
      const row = ctx.store.db
        .prepare('SELECT customer_reference FROM project WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, projectId) as { customer_reference: string | null } | undefined;
      const ref = row?.customer_reference?.trim();
      if (ref !== undefined && ref.length > 0 && !refs.includes(ref)) refs.push(ref);
    }
  }
  const words = WORDS[lang];

  const describe = (g: LineGroup, hoursPriced: boolean): string => {
    const label =
      groupBy === 'activity' && g.itemName !== null
        ? g.itemName
        : groupBy === 'phase' && g.phaseName !== null
          ? `${g.projectName}, ${g.phaseName}`
          : g.itemName ?? (groupBy === 'project' || groupBy === 'phase' || groupBy === 'person' ? g.projectName : words.work);
    const base =
      style === 'lump'
        ? `${words.work}: ${hoursText(g.billedMinutes, lang)} ${words.unit}`
        : hoursPriced
          ? label
          : g.rates.size === 1
            ? `${label}: ${hoursText(g.billedMinutes, lang)} ${words.unit} ${words.at} ${moneyText([...g.rates][0] as number, currency, lang)}`
            : `${label}: ${hoursText(g.billedMinutes, lang)} ${words.unit}`;
    const dayPart = groupBy === 'day' ? ` ${swissDate(g.firstDay)}` : '';
    const notePart = withNotes && g.notes.length > 0 ? `\n${g.notes.join('\n')}` : '';
    return `${base}${dayPart}${notePart}`;
  };

  // `cut`: what is beyond the ceiling comes off the project's hours lines in proportion, so each VAT code carries its share.
  const cutOf = new Map<LineGroup, number>();
  for (const { projectId, overMinor: minor } of cut) {
    const own = lineGroups.filter((g) => g.projectId === projectId);
    apportionNet(minor, own.map((g) => g.valueRappen)).forEach((part, i) => cutOf.set(own[i] as LineGroup, part));
    totalRappen -= minor;
  }
  const ceilingNote = (g: LineGroup): string => {
    const minor = cutOf.get(g) ?? 0;
    const plan = cut.find((x) => x.projectId === g.projectId);
    return minor === 0 || plan === undefined ? '' : `\n${words.ceiling} ${moneyText(plan.ceilingMinor, currency, lang)}: ${moneyText(minor, currency, lang)} ${words.notBilled}`;
  };

  const run = (): Result => {
    // Another writer may have agreed a ceiling, or billed against it, since it was read: nothing is drafted on an old figure.
    const now = ceilingPlans(ctx, selected);
    if (JSON.stringify(now) !== JSON.stringify({ plans, foreign })) {
      throw new BillingAbort(err('ceiling_changed_meanwhile', { ceilings: now.plans, retryable: true, reason: 'the Kostendach or what is billed against it changed since it was read; nothing was drafted' }));
    }
    const lines: (DocumentLineInput & { _group: LineGroup })[] = lineGroups.map((g) => {
      // pj-bill-text (e7, n9): hours x rate only when exact: one rate, a three-decimal quantity, and A10's
      // lineGross returning the entries' integer sum. Otherwise qty 1 at the sum, hours and rate in the text.
      const rate = g.rates.size === 1 ? ([...g.rates][0] as number) : null;
      const qtyExact = (g.billedMinutes * 1000) % 60 === 0;
      const qtyMilli = qtyExact ? (g.billedMinutes * 1000) / 60 : 0;
      const exact = style === 'hours_rate' && rate !== null && qtyExact && qtyMilli > 0 && lineGross(qtyMilli, rate) === g.valueRappen;
      return {
        description: `${describe(g, exact)}${ceilingNote(g)}`,
        quantityMilli: exact ? qtyMilli : 1000,
        unitPriceMinor: exact ? (rate as number) : g.valueRappen,
        taxCode: g.facts.taxCode,
        ...((cutOf.get(g) ?? 0) > 0 ? { discount: { amountMinor: cutOf.get(g) as number, grows: false } } : {}),
        ...(g.facts.itemId !== null ? { itemId: g.facts.itemId } : {}),
        // pj-bill-supply (MWSTG Art. 26 Abs. 2 lit. c): the line's service period from its entries' Swiss days.
        supplyDate: g.firstDay,
        ...(g.lastDay !== g.firstDay ? { supplyPeriodEnd: g.lastDay } : {}),
        _group: g,
      };
    });
    // D285 wo-doc-project (D239 pj-use-document): `billing.document_project` on names the draft's project(s) in its
    // note, where the document carries its other references. off (default) keeps the note as it was.
    const projectNames = getSetting<string>(ctx, 'billing.document_project') === 'on' ? [...new Set(lineGroups.map((g) => g.projectName))] : [];
    const parts = [
      'Zeitabrechnung',
      ...(projectNames.length > 0 ? [`${words.project}: ${projectNames.join(', ')}`] : []),
      ...(refs.length > 0 ? [`${words.ref}: ${refs.join(', ')}`] : []),
    ];
    const notes = parts.join(', ');
    const expenseInputs: DocumentLineInput[] = expenseLines.map((x) => ({
      description: x.item.unitLabel !== undefined ? `${x.item.description} (${x.item.unitLabel})` : x.item.description,
      quantityMilli: x.quantityMilli,
      unitPriceMinor: x.unitPriceMinor,
      taxCode: x.taxCode,
      supplyDate: x.item.day,
      ...(x.item.sale === undefined ? {} : { itemId: x.item.sale.itemId }),
    }));
    const created = createDocument(ctx, {
      type: 'invoice',
      contactId,
      currency,
      lines: [...lines.map(({ _group: _g, ...line }) => line), ...expenseInputs],
      notes,
      ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
      // D343: the work is done, so late and over the limit are told and ask for nothing.
    }, { continuation: 'Fortsetzung: Zeitabrechnung erfasster Stunden', tellOnly: true });
    if (!created.ok) throw new BillingAbort(created);
    const invoice = created as unknown as { document: { id: string }; lines: { id: string }[] };
    const invoiceId = invoice.document.id;
    const lineIds: string[] = [];
    const billedEntryIds: string[] = [];
    const claims: TimeClaim[] = [];
    const lineReport: unknown[] = [];
    lines.forEach((line, index) => {
      const lineId = invoice.lines[index]?.id;
      if (lineId === undefined) throw new BillingAbort(err('invoice_line_missing', { position: index + 1 }));
      const g = line._group;
      lineIds.push(lineId);
      if (g.facts.itemId === null && g.facts.overrideAccountId !== null) setAccountOverride(ctx, lineId, g.facts.overrideAccountId);
      for (const entryId of g.entryIds) {
        claims.push({ entryId, invoiceLineId: lineId });
        billedEntryIds.push(entryId);
      }
      lineReport.push({
        lineId,
        projectId: g.projectId,
        entryIds: g.entryIds,
        valueRappen: g.valueRappen,
        ...((cutOf.get(g) ?? 0) > 0 ? { ceilingCutRappen: cutOf.get(g) as number } : {}),
        workedMinutes: g.workedMinutes,
        billedMinutes: g.billedMinutes,
        writedownMinutes: g.workedMinutes - g.billedMinutes,
        supplyFrom: g.firstDay,
        supplyTo: g.lastDay,
        taxCode: g.facts.taxCode,
        account: g.facts.accountNumber,
      });
    });
    const lost = claimTimeEntries(ctx, claims);
    if (lost !== null) throw new BillingAbort(lost);
    // D239 P3: claim each expense onto its line; one another draft took since the read rolls everything back.
    const bySource = new Map<string, { id: string; invoiceLineId: string }[]>();
    const billedExpenses: { source: string; id: string; lineId: string }[] = [];
    expenseLines.forEach((x, index) => {
      const lineId = invoice.lines[lines.length + index]?.id;
      if (lineId === undefined) throw new BillingAbort(err('invoice_line_missing', { position: lines.length + index + 1 }));
      lineIds.push(lineId);
      if (x.overrideAccountId !== null) setAccountOverride(ctx, lineId, x.overrideAccountId);
      const list = bySource.get(x.item.source) ?? [];
      list.push({ id: x.item.id, invoiceLineId: lineId });
      bySource.set(x.item.source, list);
      billedExpenses.push({ source: x.item.source, id: x.item.id, lineId });
    });
    for (const [name, list] of bySource) {
      const taken = rebillSource(name)?.claim(ctx, list) ?? list.map((l) => l.id);
      if (taken.length > 0) throw new BillingAbort(err('already_billed', { items: taken.map((id) => ({ source: name, id })), reason: 'these expenses were billed by another draft since they were read; nothing was drafted' }));
    }
    // An hour once billed leaves every open list, so what the invoice does not carry is said here (pj-te-travel).
    const travel = travelLeftOut(rows);
    if (ceilingMode !== ceilingDefault) {
      for (const projectId of new Set([...over, ...foreign].map((plan) => plan.projectId))) {
        const at = ctx.clock.now();
        ctx.store.db
          .prepare('INSERT INTO project_ceiling_override (id, workspace_id, project_id, invoice_id, mode, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(ctx.ids.next('project_ceiling_override'), ctx.workspaceId, projectId, invoiceId, ceilingMode, ceilingReason, ctx.actor, at);
        ctx.audit.record({ entityKind: 'project', entityId: projectId, action: 'ceiling_override', actor: ctx.actor, at });
      }
    }
    return ok({
      invoiceId,
      lineIds,
      billedEntryIds,
      billedExpenses,
      totalRappen,
      currency,
      lines: lineReport,
      ...(heldEntryIds.length > 0 ? { heldEntryIds } : {}),
      ...passWarnings(created, [
        ...over.map((plan) => ({ code: ceilingMode === 'warn' ? 'over_ceiling' : cut.includes(plan) ? 'ceiling_cut' : 'ceiling_held', ...plan })),
        ...foreign.map((f) => ({ code: 'ceiling_other_currency', ...f, currency })),
        ...(travel !== null ? [{ code: 'travel_not_billed', ...travel }] : []),
        ...overlapPairs(ctx, rows).map((pair) => ({ code: 'entries_overlap', ...pair })),
      ]),
    });
  };

  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'billing_generate_invoice', run);
    }
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof BillingAbort) return e.result;
    throw e;
  }
}

// --- the one give-back (US-B02.3, D239 P0) -------------------------------------------------------------

/**
 * What of an entry sets the line that bills it: the amount, the project it is for, its activity (account and VAT code) and
 * its day. Kept with every give-back (`time_billing_release.billed_as`): nobody can edit a billed entry, so it stands
 * there as it was billed.
 */
const BILLED_FACTS = ['project_id', 'minutes', 'billable', 'billable_minutes', 'rate_minor', 'rate_currency', 'item_id', 'started_at'] as const;

const billedFactsOf = (ctx: WorkspaceContext, row: Record<string, unknown>): string =>
  JSON.stringify(BILLED_FACTS.map((f) => (f === 'started_at' && typeof row[f] === 'string' ? workDayOf(ctx, row[f]) : (row[f] ?? null))));

export type ReleaseCause = 'manual' | 'draft_cancel' | 'draft_rewrite' | 'credit_note' | 'invoice_cancel';

/**
 * Critic 2511 (area 09, finding 1): a document that carries live Mandat draws, as a SQL condition on `doc` (a
 * document id column) in the workspace column `ws`. Hours a Mandat drew stay billed whatever corrects the invoice
 * (the draws stay live, so a give-back would bill them twice); the correction is the credit note plus a manual
 * invoice. Every give-back of billed time reads this, here at the chokepoint and in the lists that offer one.
 */
export function mandateDocSql(ws: string, doc: string): string {
  return `EXISTS (SELECT 1 FROM retainer_draws_live mdr WHERE mdr.workspace_id = ${ws} AND mdr.invoice_id = ${doc})`;
}

/**
 * Give the billed entries on these invoice lines back: each returns to the status it was billed from (`locked`
 * stays locked, n8), its line link cleared, and one `time_billing_release` row records it. Runs INSIDE the
 * caller's transaction; returns the released ids. Tenant-scoped. THE one place billed time turns back, so the
 * Mandat guard lives here too (critic 2511 finding 1): an entry on a line of a Mandat invoice is never released,
 * whichever path asks (hand release, draft cancel or rewrite, a credit note under any setting).
 */
export function releaseEntriesOnLines(
  ctx: WorkspaceContext,
  lineIds: readonly string[],
  cause: ReleaseCause,
  extra: { invoiceId?: string | null; creditNoteId?: string | null; actor?: string | null } = {},
): string[] {
  if (lineIds.length === 0) return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT te.* FROM time_entry te
        WHERE te.workspace_id = ? AND te.status = 'billed' AND te.invoice_line_id IN (${lineIds.map(() => '?').join(', ')})
          AND NOT EXISTS (
            SELECT 1 FROM document_line gl
             WHERE gl.workspace_id = te.workspace_id AND gl.id = te.invoice_line_id AND ${mandateDocSql('gl.workspace_id', 'gl.document_id')})`,
    )
    .all(ctx.workspaceId, ...lineIds) as ({ id: string; project_id: string; invoice_line_id: string; billed_from_status: string | null } & Record<string, unknown>)[];
  const now = ctx.clock.now();
  const audit = ctx.store.db.prepare(
    `INSERT INTO time_billing_release (id, workspace_id, time_entry_id, project_id, invoice_id, invoice_line_id, credit_note_id, cause, restored_status, released_at, actor, billed_as)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const released: string[] = [];
  for (const row of rows) {
    const restored = row.billed_from_status === 'locked' ? 'locked' : 'approved';
    const back = tryMoveStatus(ctx, {
      family: 'time_entry',
      id: row.id,
      from: 'billed',
      to: restored,
      set: { invoice_line_id: null, billed_from_status: null, updated_at: now },
    });
    if (!back.moved) continue;
    audit.run(
      ctx.ids.next('time_billing_release'),
      ctx.workspaceId,
      row.id,
      row.project_id,
      extra.invoiceId ?? null,
      row.invoice_line_id,
      extra.creditNoteId ?? null,
      cause,
      restored,
      now,
      extra.actor ?? null,
      billedFactsOf(ctx, row),
    );
    released.push(row.id);
  }
  return released;
}

/** The ids of a document's lines, tenant-scoped. */
function documentLineIds(ctx: WorkspaceContext, documentId: string): string[] {
  return (
    ctx.store.db.prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ?').all(ctx.workspaceId, documentId) as {
      id: string;
    }[]
  ).map((r) => r.id);
}

/** How many billed entries sit on a document's lines. */
function billedEntryCount(ctx: WorkspaceContext, documentId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM time_entry te JOIN document_line dl ON dl.id = te.invoice_line_id AND dl.workspace_id = te.workspace_id
        WHERE te.workspace_id = ? AND te.status = 'billed' AND dl.document_id = ?`,
    )
    .get(ctx.workspaceId, documentId) as { n: number };
  return row.n;
}

// --- US-B02.3: release billed time back to the pile ---------------------------------------------------

export interface ReleaseLinesInput {
  invoiceId?: string;
  lineIds?: unknown;
  actor?: string;
  idempotencyKey?: string;
}

/**
 * US-B02.3, US-B02.12 (pj-bill-release-ui): give the entries backing a DRAFT invoice's lines back. Refuses a
 * finalised invoice with `invoice_not_draft` (its correction is a credit note, US-B02.10). Releasing
 * already-released lines is a no-op. Every refusal is pre-checked (TX-atomic).
 */
export function releaseLines(ctx: WorkspaceContext, input: ReleaseLinesInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'billing_release_time');
    if (replay !== undefined) return replay;
  }

  const hasInvoice = typeof input.invoiceId === 'string' && input.invoiceId.length > 0;
  const hasLines = Array.isArray(input.lineIds) && input.lineIds.length > 0;
  if (hasInvoice === hasLines) return err('invalid_input', { field: 'invoiceId|lineIds' });

  let invoiceId: string;
  let lineIdSet: string[];
  if (hasInvoice) {
    invoiceId = input.invoiceId as string;
    const doc = ctx.store.db
      .prepare('SELECT id, type, status FROM document WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, invoiceId) as { id: string; type: string; status: string } | undefined;
    if (doc === undefined) return err('not_found', { invoiceId });
    if (doc.type !== 'invoice') return err('not_an_invoice', { invoiceId, type: doc.type });
    if (doc.status !== 'draft') return err('invoice_not_draft', { invoiceId, status: doc.status });
    lineIdSet = documentLineIds(ctx, invoiceId);
  } else {
    const lineIds = [...new Set(input.lineIds as string[])];
    if (lineIds.some((l) => typeof l !== 'string' || l.length === 0)) return err('invalid_input', { field: 'lineIds' });
    const docs = ctx.store.db
      .prepare(
        `SELECT DISTINCT d.id, d.type, d.status
           FROM document_line dl JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
          WHERE dl.workspace_id = ? AND dl.id IN (${lineIds.map(() => '?').join(', ')})`,
      )
      .all(ctx.workspaceId, ...lineIds) as { id: string; type: string; status: string }[];
    if (docs.length === 0) return err('not_found', { lineIds });
    if (docs.length > 1) return err('mixed_invoices', { invoiceIds: docs.map((d) => d.id) });
    const doc = docs[0] as { id: string; type: string; status: string };
    if (doc.type !== 'invoice') return err('not_an_invoice', { invoiceId: doc.id, type: doc.type });
    if (doc.status !== 'draft') return err('invoice_not_draft', { invoiceId: doc.id, status: doc.status });
    invoiceId = doc.id;
    lineIdSet = lineIds;
  }
  // Critic 0424 (B04 finding 2): a Mandat draft's time is the Mandat's. Released here, the draft would keep
  // its period's fee draw while the next draw billed the same hours again. A Mandat invoice is never voided
  // (B04, void parked 24.11.2026): it is issued and corrected by a credit note. Pre-checked.
  if (isMandateInvoice(ctx, invoiceId)) {
    return err('mandate_invoice', {
      invoiceId,
      message: 'Dieser Entwurf gehört zu einem Mandat, seine Zeit bleibt verrechnet: stelle ihn aus und korrigiere ihn mit einer Gutschrift.',
    });
  }

  const run = (): Result => {
    const released = releaseEntriesOnLines(ctx, lineIdSet, 'manual', { invoiceId, actor: input.actor ?? null });
    const releasedExpenses = releaseRebillOnLines(ctx, lineIdSet);
    return ok({ invoiceId, releasedEntryIds: released, releasedCount: released.length, releasedExpenseIds: releasedExpenses });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'billing_release_time', run);
  }
  return ctx.store.tx(run);
}

// --- US-B02.10: the hours of a credited invoice (pj-use-credit) ----------------------------------------

export interface ReleaseCreditedInput {
  creditNoteId?: string;
  actor?: string;
  idempotencyKey?: string;
}

/**
 * US-B02.10: give back the hours of the invoice lines an ISSUED credit note credits in full. Under
 * `billing.credit_note_time = never` it refuses `credit_time_stays_billed`. A partly credited line keeps its
 * hours (listed in `partialLines`). A second call is a no-op: the entries are off the line, and the audit row
 * is unique per credit note and entry.
 */
export function releaseCreditedTime(ctx: WorkspaceContext, input: ReleaseCreditedInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'billing_release_credited_time');
    if (replay !== undefined) return replay;
  }
  if (typeof input.creditNoteId !== 'string' || input.creditNoteId.length === 0) return err('invalid_input', { field: 'creditNoteId' });
  if (getSetting<string>(ctx, 'billing.credit_note_time') === 'never') {
    return err('credit_time_stays_billed', { setting: 'billing.credit_note_time', value: 'never' });
  }
  const plan = creditedLines(ctx, input.creditNoteId, false);
  if (!plan.ok) return plan;
  const { creditNoteId, invoiceId, full, partial } = plan as unknown as CreditPlan;
  // Critic 2511 finding 1: the hours a Mandat drew stay billed (its draws stay live). Pre-checked.
  if (isMandateInvoice(ctx, invoiceId)) {
    return err('mandate_invoice', {
      invoiceId,
      creditNoteId,
      correction: ['credit_note', 'manual_invoice'],
      message: 'Diese Gutschrift korrigiert eine Mandat-Rechnung: ihre Zeit bleibt verrechnet. Verrechne zu viel Berechnetes mit der Gutschrift, Fehlendes mit einer neuen Rechnung von Hand.',
    });
  }
  const run = (): Result => {
    const released = releaseEntriesOnLines(ctx, full, 'credit_note', { invoiceId, creditNoteId, actor: input.actor ?? null });
    const expenses = releaseRebillOnLines(ctx, full, { creditNoteId });
    return ok({ creditNoteId, invoiceId, releasedEntryIds: released, releasedCount: released.length, partialLines: partial, ...(expenses.length > 0 ? { releasedExpenseIds: expenses } : {}) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'billing_release_credited_time', run);
  }
  return ctx.store.tx(run);
}

interface CreditPlan {
  creditNoteId: string;
  invoiceId: string;
  full: string[];
  partial: number[];
}

/**
 * The invoice lines a credit note credits in full (their ids) and in part (their positions). `issuing` is true
 * inside the credit note's own issue transaction, where its status is still `draft`. Tenant-scoped reads.
 */
function creditedLines(ctx: WorkspaceContext, creditNoteId: string, issuing: boolean): Result {
  const credit = ctx.store.db
    .prepare('SELECT id, type, status, credited_document_id FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, creditNoteId) as { id: string; type: string; status: string; credited_document_id: string | null } | undefined;
  if (credit === undefined) return err('not_found', { creditNoteId });
  if (credit.type !== 'credit_note') return err('not_a_credit_note', { creditNoteId: credit.id, type: credit.type });
  if (!issuing && (credit.status === 'draft' || credit.status === 'cancelled')) {
    return err('credit_note_not_issued', { creditNoteId: credit.id, status: credit.status });
  }
  if (credit.credited_document_id === null) return err('credit_note_unattributed', { creditNoteId: credit.id });
  const invoiceId = credit.credited_document_id;
  const creditLines = ctx.store.db
    .prepare(`SELECT credited_line_position, quantity_milli, unit_price_minor, ${givenBackSql('l')} AS given_back, price_origin FROM document_line l WHERE workspace_id = ? AND document_id = ? AND credited_line_position IS NOT NULL`)
    .all(ctx.workspaceId, credit.id) as { credited_line_position: number; quantity_milli: number; unit_price_minor: number; given_back: number; price_origin: string | null }[];
  // D04.3a: what the lines come to, less their discounts, on both sides. US-A13.10: and with what a Skonto had taken.
  const creditedByPosition = new Map<number, number>();
  for (const l of creditLines) {
    creditedByPosition.set(l.credited_line_position, (creditedByPosition.get(l.credited_line_position) ?? 0) + l.given_back);
  }
  const invoiceLines = ctx.store.db
    .prepare('SELECT id, position, quantity_milli, unit_price_minor, line_total_minor, discount_kind FROM document_line WHERE workspace_id = ? AND document_id = ?')
    .all(ctx.workspaceId, invoiceId) as { id: string; position: number; quantity_milli: number; unit_price_minor: number; line_total_minor: number; discount_kind: string | null }[];
  const full: string[] = [];
  const partial: number[] = [];
  for (const line of invoiceLines) {
    const credited = creditedByPosition.get(line.position);
    if (credited === undefined) continue;
    // A line a discount brought to 0.00 has no money that runs out: the quantities credited decide.
    const free = line.discount_kind !== null && line.line_total_minor === 0;
    const back = free ? creditLines.filter((l) => l.credited_line_position === line.position && creditsQuantity({ quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, priceOrigin: l.price_origin }, { quantityMilli: line.quantity_milli, unitPriceMinor: line.unit_price_minor })).reduce((n, l) => n + l.quantity_milli, 0) : credited;
    if (back >= (free ? line.quantity_milli : Math.abs(line.line_total_minor))) full.push(line.id);
    else partial.push(line.position);
  }
  return ok({ creditNoteId: credit.id, invoiceId, full, partial });
}

/** US-B02.10 under `billing.credit_note_time = always`: the issue of a credit note gives its credited hours back. */
export function creditNoteIssuedHours(ctx: WorkspaceContext, documentId: string): void {
  if (getSetting<string>(ctx, 'billing.credit_note_time') !== 'always') return;
  const plan = creditedLines(ctx, documentId, true);
  if (!plan.ok) return;
  const { creditNoteId, invoiceId, full } = plan as unknown as CreditPlan;
  // Critic 2511 finding 1: a Mandat invoice's hours stay billed (the chokepoint skips them too).
  if (isMandateInvoice(ctx, invoiceId)) return;
  releaseEntriesOnLines(ctx, full, 'credit_note', { invoiceId, creditNoteId });
  releaseRebillOnLines(ctx, full, { creditNoteId });
}

/**
 * US-B02.10 under `ask`: the issued credit notes whose fully credited lines still hold billed hours, so the
 * person decides (the preview lists them). Empty under `never` and `always`.
 */
function creditNotesHoldingHours(ctx: WorkspaceContext, contactId?: string): { creditNoteId: string; invoiceId: string; contactId: string | null; entryCount: number; expenseCount?: number }[] {
  if (getSetting<string>(ctx, 'billing.credit_note_time') !== 'ask') return [];
  const notes = ctx.store.db
    .prepare(
      `SELECT DISTINCT cn.id AS id, cn.contact_id AS contactId FROM document cn
         JOIN document_line dl ON dl.document_id = cn.credited_document_id AND dl.workspace_id = cn.workspace_id
        WHERE cn.workspace_id = ? AND cn.type = 'credit_note' AND cn.status NOT IN ('draft', 'cancelled')
          AND (EXISTS (SELECT 1 FROM time_entry te WHERE te.workspace_id = dl.workspace_id AND te.invoice_line_id = dl.id AND te.status = 'billed')
               OR EXISTS (SELECT 1 FROM stock_movement_billing b WHERE b.workspace_id = dl.workspace_id AND b.invoice_line_id = dl.id AND b.released_at IS NULL))
          AND NOT ${mandateDocSql('cn.workspace_id', 'cn.credited_document_id')}
          ${contactId !== undefined ? 'AND cn.contact_id = ?' : ''}`,
    )
    .all(ctx.workspaceId, ...(contactId !== undefined ? [contactId] : [])) as { id: string; contactId: string | null }[];
  const out: { creditNoteId: string; invoiceId: string; contactId: string | null; entryCount: number; expenseCount?: number }[] = [];
  for (const n of notes) {
    const plan = creditedLines(ctx, n.id, false);
    if (!plan.ok) continue;
    const { invoiceId, full } = plan as unknown as CreditPlan;
    if (full.length === 0) continue;
    const count = (
      ctx.store.db
        .prepare(`SELECT COUNT(*) AS n FROM time_entry WHERE workspace_id = ? AND status = 'billed' AND invoice_line_id IN (${full.map(() => '?').join(', ')})`)
        .get(ctx.workspaceId, ...full) as { n: number }
    ).n;
    const expenses = captureRebill(ctx, full).length;
    if (count + expenses > 0) out.push({ creditNoteId: n.id, invoiceId, contactId: n.contactId, entryCount: count, ...(expenses > 0 ? { expenseCount: expenses } : {}) });
  }
  return out;
}

// --- the A10 draft-line hook (pj-use-draft-cancel, pj-use-duplicate) ----------------------------------

interface CapturedLine {
  lineId: string;
  accountOverrideId: string | null;
  entryIds: string[];
  rebill: { source: string; id: string }[];
}

/** Whether billed hours or a rebilled expense hang on this line. */
export function lineCarriesHours(ctx: WorkspaceContext, lineId: string): boolean {
  return (
    ctx.store.db.prepare("SELECT 1 AS one FROM time_entry WHERE workspace_id = ? AND status = 'billed' AND invoice_line_id = ? LIMIT 1").get(ctx.workspaceId, lineId) !== undefined ||
    captureRebill(ctx, [lineId]).length > 0
  );
}

/** A pure read: under `billing.release_on_draft_change = refuse` a draft holding hours refuses the change. */
export function draftHoursGuard(ctx: WorkspaceContext, documentId: string, change: 'rewrite' | 'cancel'): Result | null {
  if (getSetting<string>(ctx, 'billing.release_on_draft_change') !== 'refuse') return null;
  const n = billedEntryCount(ctx, documentId) + captureRebill(ctx, documentLineIds(ctx, documentId)).length;
  if (n === 0) return null;
  return err('time_backed_lines', {
    documentId,
    change,
    entryCount: n,
    hint: 'give the hours back first (billing_release_time), or set billing.release_on_draft_change to auto',
  });
}

/** What a draft's lines carry (billed hours, rebilled expenses), read before a rewrite deletes them. */
export function captureDraftHours(ctx: WorkspaceContext, documentId: string): CapturedLine[] {
  const lines = ctx.store.db
    .prepare('SELECT id, account_override_id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as { id: string; account_override_id: string | null }[];
  if (lines.length === 0) return [];
  const ids = lines.map((l) => l.id);
  const entries = ctx.store.db
    .prepare(`SELECT id, invoice_line_id FROM time_entry WHERE workspace_id = ? AND status = 'billed' AND invoice_line_id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`)
    .all(ctx.workspaceId, ...ids) as { id: string; invoice_line_id: string }[];
  const rebill = captureRebill(ctx, ids);
  return lines
    .map((l) => ({
      lineId: l.id,
      accountOverrideId: l.account_override_id,
      entryIds: entries.filter((e) => e.invoice_line_id === l.id).map((e) => e.id),
      rebill: rebill.filter((r) => r.invoiceLineId === l.id).map((r) => ({ source: r.source, id: r.id })),
    }))
    .filter((l) => l.entryIds.length > 0 || l.rebill.length > 0);
}

/**
 * After a draft's lines were rewritten: what a line carried stays with the line that kept its id (D315; which stored line
 * a line sent without an id is was decided before the write, `draftLineMatch.ts`). A line that is gone gives its hours and
 * expenses back. Returns a `time_released` warning when anything went back.
 */
export function repointDraftHours(ctx: WorkspaceContext, documentId: string, captured: unknown): unknown[] {
  return [...giveBackLeftLines(ctx, documentId, captured), ...pastCeilingWarnings(ctx, documentId), ...ceilingNotesThatDiffer(ctx, documentId)];
}

function giveBackLeftLines(ctx: WorkspaceContext, documentId: string, captured: unknown): unknown[] {
  const old = Array.isArray(captured) ? (captured as CapturedLine[]) : [];
  if (old.length === 0) return [];
  const lines = new Set(documentLineIds(ctx, documentId));
  const toRelease: string[] = [];
  const expensesBack: { source: string; id: string }[] = [];
  for (const o of old) {
    if (!lines.has(o.lineId)) {
      toRelease.push(o.lineId);
      expensesBack.push(...o.rebill);
    } else if (o.accountOverrideId !== null) setAccountOverride(ctx, o.lineId, o.accountOverrideId);
  }
  // The old lines are gone; their entries still point at the dead ids until released here.
  const released = releaseEntriesOnLines(ctx, toRelease, 'draft_rewrite', { invoiceId: documentId });
  const bySource = new Map<string, string[]>();
  for (const r of expensesBack) bySource.set(r.source, [...(bySource.get(r.source) ?? []), r.id]);
  const releasedExpenses: string[] = [];
  for (const [name, ids] of bySource) releasedExpenses.push(...(rebillSource(name)?.release(ctx, ids) ?? []));
  return released.length + releasedExpenses.length > 0
    ? [{ code: 'time_released', entryIds: released, count: released.length, expenseIds: releasedExpenses }]
    : [];
}

export function releaseDraftHours(ctx: WorkspaceContext, documentId: string): unknown[] {
  const lineIds = documentLineIds(ctx, documentId);
  const released = releaseEntriesOnLines(ctx, lineIds, 'draft_cancel', { invoiceId: documentId });
  const releasedExpenses = releaseRebillOnLines(ctx, lineIds);
  return released.length + releasedExpenses.length > 0
    ? [{ code: 'time_released', entryIds: released, count: released.length, expenseIds: releasedExpenses }]
    : [];
}

interface GivenBackHour {
  entryId: string;
  invoiceLineId: string;
  /** The status it stands in now; null when it was deleted. */
  status: string | null;
  /** Whether it is still what was billed. */
  asBilled: boolean;
}

/** The hours a credit note gave back, with the invoice line each came from and how each stands now. */
function hoursGivenBackBy(ctx: WorkspaceContext, creditNoteId: string): GivenBackHour[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.time_entry_id AS entryId, r.invoice_line_id AS invoiceLineId, r.billed_as AS billedAs, r.released_at AS releasedAt, te.*
         FROM time_billing_release r LEFT JOIN time_entry te ON te.workspace_id = r.workspace_id AND te.id = r.time_entry_id
        WHERE r.workspace_id = ? AND r.credit_note_id = ? AND r.invoice_line_id IS NOT NULL ORDER BY r.time_entry_id`,
    )
    .all(ctx.workspaceId, creditNoteId) as ({ entryId: string; invoiceLineId: string; billedAs: string | null; releasedAt: string; status: string | null } & Record<string, unknown>)[];
  return rows.map((r) => ({
    entryId: r.entryId,
    invoiceLineId: r.invoiceLineId,
    status: r.status,
    asBilled: r.billedAs !== null ? r.billedAs === billedFactsOf(ctx, r) : !editedSince(ctx, r.entryId, r.releasedAt),
  }));
}

/** Whether the entry's own history holds an edit of what sets its bill, on or after an instant (give-backs from before `billed_as`). */
function editedSince(ctx: WorkspaceContext, entryId: string, at: string): boolean {
  const events = ctx.store.db
    .prepare('SELECT changes FROM time_entry_event WHERE workspace_id = ? AND entry_id = ? AND at >= ? AND changes IS NOT NULL')
    .all(ctx.workspaceId, entryId, at) as { changes: string }[];
  return events.some((e) => {
    const changed = JSON.parse(e.changes) as Record<string, unknown>;
    return BILLED_FACTS.some((f) => f in changed);
  });
}

/** An hour can stand on its invoice again from the statuses hours are billed from: a month locked meanwhile changes nothing. */
const mayBeBilled = (h: GivenBackHour): h is GivenBackHour & { status: string } => h.status === 'approved' || h.status === 'locked';

/**
 * US-B02.37: a credit note is not cancelled when its hours or goods were billed again (its invoice would bill them a second
 * time), nor when they are no longer what that invoice billed. A pure read; anything but such a credit note passes.
 */
export function rebilledSinceCredit(ctx: WorkspaceContext, documentId: string): Result | null {
  const hours = hoursGivenBackBy(ctx, documentId);
  const goods = goodsGivenBackBy(ctx, documentId);
  const refuse = (error: string, message: string, entries: GivenBackHour[], moved: typeof goods): Result | null =>
    entries.length + moved.length === 0 ? null : err(error, { documentId, entryIds: entries.map((h) => h.entryId), movementIds: moved.map((g) => g.movementId), message });
  return (
    refuse(
      'billed_again',
      'Zeit oder Ware dieser Gutschrift ist inzwischen neu verrechnet: nimm sie zuerst von der neuen Rechnung.',
      hours.filter((h) => h.status === 'billed'),
      goods.filter((g) => g.billedAgain),
    ) ??
    refuse(
      'changed_since_credit',
      'Zeit oder Ware dieser Gutschrift ist nicht mehr so, wie sie verrechnet wurde: stelle sie wieder so her oder lass die Gutschrift stehen.',
      hours.filter((h) => !mayBeBilled(h) || !h.asBilled),
      goods.filter((g) => g.stillOut < g.qty),
    )
  );
}

/**
 * US-B02.37, in the cancel's own transaction. A cancelled invoice bills nothing any more, so what stood on it is open
 * again; a cancelled credit note credits nothing any more, so what it gave back stands on its invoice again.
 */
export function cancelledHours(ctx: WorkspaceContext, documentId: string): void {
  const doc = ctx.store.db.prepare('SELECT type FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { type: string } | undefined;
  if (doc?.type === 'invoice') {
    const lineIds = documentLineIds(ctx, documentId);
    releaseEntriesOnLines(ctx, lineIds, 'invoice_cancel', { invoiceId: documentId, actor: ctx.actor });
    releaseRebillOnLines(ctx, lineIds);
    return;
  }
  if (doc?.type !== 'credit_note') return;
  const now = ctx.clock.now();
  for (const h of hoursGivenBackBy(ctx, documentId)) {
    if (!mayBeBilled(h)) continue;
    tryMoveStatus(ctx, {
      family: 'time_entry',
      id: h.entryId,
      from: h.status,
      to: 'billed',
      // As the claim keeps it: an hour locked meanwhile is locked again when it is freed.
      set: { invoice_line_id: h.invoiceLineId, billed_from_status: h.status, updated_at: now },
    });
  }
  takeBackGoods(ctx, documentId);
}

export function duplicateHoursWarnings(ctx: WorkspaceContext, sourceId: string): unknown[] {
  const n = billedEntryCount(ctx, sourceId);
  const expenses = captureRebill(ctx, documentLineIds(ctx, sourceId)).length;
  return [
    ...(n > 0 ? [{ code: 'time_already_billed', count: n, reason: 'the copy carries no hours: they stay billed on the original' }] : []),
    ...(expenses > 0 ? [{ code: 'expense_already_billed', count: expenses, reason: 'the copy bills no expenses or goods again: they stay billed on the original' }] : []),
  ];
}

// --- US-B02.28, .29: fixed fee and milestone fee (pj-bill-fixed, pj-bill-milestone) ----------------------

/** What fee lines of a project still count: their invoice exists and is not cancelled. */
function liveFeeBilled(ctx: WorkspaceContext, projectId: string, kind: 'fixed' | 'milestone', phaseId?: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(f.amount_minor), 0) AS total, COUNT(*) AS n FROM project_fee_billing f
         JOIN document d ON d.id = f.invoice_id AND d.workspace_id = f.workspace_id
        WHERE f.workspace_id = ? AND f.project_id = ? AND f.kind = ? AND d.status <> 'cancelled'
          ${phaseId !== undefined ? 'AND f.phase_id = ?' : ''}`,
    )
    .get(ctx.workspaceId, projectId, kind, ...(phaseId !== undefined ? [phaseId] : [])) as { total: number; n: number };
  return kind === 'milestone' ? row.n : row.total;
}

interface FeeProject {
  id: string;
  name: string;
  contact_id: string;
  currency: string;
  billing_method: string | null;
  fixed_fee_minor: number | null;
}

function readFeeProject(ctx: WorkspaceContext, projectId: string): FeeProject | undefined {
  const cols = ['id', 'name', 'contact_id', 'currency'];
  cols.push(hasColumn(ctx, 'project', 'billing_method') ? 'billing_method' : 'NULL AS billing_method');
  cols.push(hasColumn(ctx, 'project', 'fixed_fee_minor') ? 'fixed_fee_minor' : 'NULL AS fixed_fee_minor');
  return ctx.store.db.prepare(`SELECT ${cols.join(', ')} FROM project WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, projectId) as
    | FeeProject
    | undefined;
}

/**
 * Critic 2511 (area 09, finding 3, pj-bill-race): the fee half of the one-bill guarantee. The callers read what is
 * billed BEFORE the transaction; with two writers on one book file (D12) the other may bill the same fee between
 * that read and this transaction. Re-read INSIDE the transaction (IMMEDIATE, so no writer interleaves): a fixed
 * fee whose rest no longer holds this amount, or a milestone whose (project, phase) is billed, refuses the
 * retryable `fee_billed_meanwhile`; the draft rolls back and nothing is memoised. A retry reads the settled answer.
 */
function feeBilledMeanwhile(ctx: WorkspaceContext, project: FeeProject, fee: { amountMinor: number; kind: 'fixed' | 'milestone'; phaseId: string | null }): Result | null {
  if (fee.kind === 'milestone') {
    if (liveFeeBilled(ctx, project.id, 'milestone', fee.phaseId ?? undefined) === 0) return null;
    return err('fee_billed_meanwhile', { projectId: project.id, phaseId: fee.phaseId, kind: fee.kind, retryable: true, reason: 'this milestone was billed by another writer since it was read; nothing was drafted' });
  }
  const rest = (project.fixed_fee_minor ?? 0) - liveFeeBilled(ctx, project.id, 'fixed');
  if (fee.amountMinor <= rest) return null;
  return err('fee_billed_meanwhile', { projectId: project.id, kind: fee.kind, restMinor: Math.max(0, rest), amountMinor: fee.amountMinor, retryable: true, reason: 'the fee was billed by another writer since it was read; nothing was drafted' });
}

/** Draft one fee line for a project, record it, all in one transaction. Pre-checked by the callers, re-checked inside. */
function draftFeeLine(
  ctx: WorkspaceContext,
  project: FeeProject,
  fee: { amountMinor: number; description: string; kind: 'fixed' | 'milestone'; phaseId: string | null; supplyDate: string },
  idempotencyKey: string | undefined,
  op: string,
  overrideReason: string | undefined,
): Result {
  const resolver = makeResolver(ctx, project.contact_id);
  const facts = lineFactsOf(resolver, {}, fee.supplyDate);
  if (facts.taxCode === null && resolver.registeredOn(fee.supplyDate)) {
    return err('vat_code_missing', { account: facts.accountNumber, reason: 'a VAT-registered book bills a fee only with a VAT code' });
  }
  if (facts.taxCode !== null) {
    const resolved = resolver.rateOf(facts.taxCode, fee.supplyDate);
    if (!resolved.ok) return resolved;
  }
  const run = (): Result => {
    const meanwhile = feeBilledMeanwhile(ctx, project, fee);
    if (meanwhile !== null) throw new BillingAbort(meanwhile);
    const created = createDocument(ctx, {
      type: 'invoice',
      contactId: project.contact_id,
      currency: project.currency,
      lines: [{ description: fee.description, quantityMilli: 1000, unitPriceMinor: fee.amountMinor, taxCode: facts.taxCode, supplyDate: fee.supplyDate }],
      notes: fee.kind === 'fixed' ? 'Pauschalhonorar' : 'Meilenstein',
      ...(overrideReason !== undefined ? { overrideReason } : {}),
    }, { continuation: 'Fortsetzung: Honorar eines Projekts', tellOnly: true });
    if (!created.ok) throw new BillingAbort(created);
    const invoice = created as unknown as { document: { id: string }; lines: { id: string }[] };
    const lineId = invoice.lines[0]?.id as string;
    if (facts.overrideAccountId !== null) setAccountOverride(ctx, lineId, facts.overrideAccountId);
    ctx.store.db
      .prepare(
        `INSERT INTO project_fee_billing (id, workspace_id, project_id, phase_id, kind, invoice_id, invoice_line_id, amount_minor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('project_fee_billing'), ctx.workspaceId, project.id, fee.phaseId, fee.kind, invoice.document.id, lineId, fee.amountMinor, ctx.clock.now());
    return ok({ invoiceId: invoice.document.id, lineIds: [lineId], amountMinor: fee.amountMinor, currency: project.currency, ...passWarnings(created) });
  };
  try {
    if (typeof idempotencyKey === 'string' && idempotencyKey.length > 0) return ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, op, run);
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof BillingAbort) return e.result;
    throw e;
  }
}

export interface FixedFeeInput {
  projectId?: string;
  /** `rest` (default): the fee minus what fee lines already billed; `amount`: a part of the rest. */
  mode?: string;
  amountMinor?: number;
  /** D343: why a blocked, paused or no longer active customer is billed (audited). */
  overrideReason?: string;
  idempotencyKey?: string;
}

/** US-B02.28 (pj-bill-fixed): bill a fixed-fee project's fee in full or the rest, never more than the fee. */
export function generateFixedFee(ctx: WorkspaceContext, input: FixedFeeInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'billing_generate_fixed_fee');
    if (replay !== undefined) return replay;
  }
  if (typeof input.projectId !== 'string' || input.projectId.length === 0) return err('invalid_input', { field: 'projectId' });
  const project = readFeeProject(ctx, input.projectId);
  if (project === undefined) return err('project_not_found', { projectId: input.projectId });
  if (project.billing_method !== 'fixed' || typeof project.fixed_fee_minor !== 'number' || project.fixed_fee_minor <= 0) {
    return err('not_a_fixed_fee_project', { projectId: project.id, billingMethod: project.billing_method ?? 'hourly' });
  }
  const rest = project.fixed_fee_minor - liveFeeBilled(ctx, project.id, 'fixed');
  if (rest <= 0) return err('fee_fully_billed', { projectId: project.id, feeMinor: project.fixed_fee_minor });
  const mode = input.mode ?? 'rest';
  if (mode !== 'rest' && mode !== 'amount') return err('invalid_input', { field: 'mode', known: ['rest', 'amount'] });
  let amount = rest;
  if (mode === 'amount') {
    if (!Number.isInteger(input.amountMinor) || (input.amountMinor as number) <= 0) return err('invalid_input', { field: 'amountMinor' });
    if ((input.amountMinor as number) > rest) return err('fee_exceeded', { projectId: project.id, restMinor: rest, amountMinor: input.amountMinor });
    amount = input.amountMinor as number;
  }
  const words = WORDS[lineLangOf(ctx, project.contact_id)];
  const label = amount === project.fixed_fee_minor ? words.fee : words.rest;
  return draftFeeLine(
    ctx,
    project,
    { amountMinor: amount, description: `${label} ${project.name}`, kind: 'fixed', phaseId: null, supplyDate: today(ctx) },
    input.idempotencyKey,
    'billing_generate_fixed_fee',
    input.overrideReason,
  );
}

export interface MilestoneFeeInput {
  phaseId?: string;
  /** D343: why a blocked, paused or no longer active customer is billed (audited). */
  overrideReason?: string;
  idempotencyKey?: string;
}

/** US-B02.29 (pj-bill-milestone): bill a done phase's fee once, when `billing.milestone_fees = on`. */
export function generateMilestoneFee(ctx: WorkspaceContext, input: MilestoneFeeInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'billing_generate_milestone');
    if (replay !== undefined) return replay;
  }
  if (getSetting<string>(ctx, 'billing.milestone_fees') !== 'on') return err('setting_off', { setting: 'billing.milestone_fees' });
  if (typeof input.phaseId !== 'string' || input.phaseId.length === 0) return err('invalid_input', { field: 'phaseId' });
  const feeCol = hasColumn(ctx, 'project_phase', 'fee_minor') ? 'fee_minor' : 'NULL AS fee_minor';
  const phase = ctx.store.db
    .prepare(`SELECT id, project_id, name, done_at, milestone_on, ${feeCol} FROM project_phase WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, input.phaseId) as { id: string; project_id: string; name: string; done_at: string | null; milestone_on: string | null; fee_minor: number | null } | undefined;
  if (phase === undefined) return err('phase_not_found', { phaseId: input.phaseId });
  if (typeof phase.fee_minor !== 'number' || phase.fee_minor <= 0) return err('phase_without_fee', { phaseId: phase.id });
  if (phase.done_at === null) return err('milestone_not_done', { phaseId: phase.id });
  if (liveFeeBilled(ctx, phase.project_id, 'milestone', phase.id) > 0) return err('milestone_already_billed', { phaseId: phase.id });
  const project = readFeeProject(ctx, phase.project_id);
  if (project === undefined) return err('project_not_found', { projectId: phase.project_id });
  return draftFeeLine(
    ctx,
    project,
    { amountMinor: phase.fee_minor, description: `${project.name}, ${phase.name}`, kind: 'milestone', phaseId: phase.id, supplyDate: workDayOf(ctx, phase.done_at) },
    input.idempotencyKey,
    'billing_generate_milestone',
    input.overrideReason,
  );
}

// --- US-B02.4: the WIP report ------------------------------------------------------------------------

export interface WipReportInput {
  asOf?: string;
  projectId?: string;
  contactId?: string;
}

/**
 * US-B02.4: billable-but-unbilled value as of a Swiss day, per project and its client, purely (P5). Over the SAME
 * chokepoint the preview and generation read, so WIP minus invoiced nets to zero to the Rappen. Informational
 * only: booking 1280 against 3940 is parked as A51. One total per currency (pj-bill-currency).
 */
export function wipReport(ctx: WorkspaceContext, input: WipReportInput = {}): Result {
  const asOf = typeof input.asOf === 'string' && input.asOf.length >= 10 ? input.asOf.slice(0, 10) : today(ctx);
  const rows = eligibleEntries(ctx, {
    through: asOf,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.contactId !== undefined ? { contactId: input.contactId } : {}),
  });

  interface WipRow { projectId: string; contactId: string | null; wipRappen: number; minutes: number; entryCount: number; oldestDay: string | null; currency: string }
  const byProject = new Map<string, WipRow>();
  for (const row of rows) {
    const value = valueOf(ctx, row);
    const key = `${row.project_id}|${row.rate_currency}`;
    let w = byProject.get(key);
    if (w === undefined) {
      w = { projectId: row.project_id, contactId: row.project_contact_id, wipRappen: 0, minutes: 0, entryCount: 0, oldestDay: null, currency: row.rate_currency };
      byProject.set(key, w);
    }
    w.wipRappen += value;
    w.minutes += billedMinutesOf(ctx, row);
    w.entryCount += 1;
    const day = workDayOf(ctx, row.started_at);
    if (w.oldestDay === null || day < w.oldestDay) w.oldestDay = day;
  }

  // US-B02.35: what a Kostendach no longer pays is named beside the value, so nobody books it as work the customer owes.
  const plans = ceilingPlans(ctx, rows).plans;
  const beyond = (w: WipRow): number => plans.find((plan) => plan.projectId === w.projectId && plan.currency === w.currency)?.overMinor ?? 0;
  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const wipRows = [...byProject.values()].map((w) => ({
    projectId: w.projectId,
    contactId: w.contactId,
    currency: w.currency,
    wipRappen: w.wipRappen,
    ...(beyond(w) > 0 ? { overCeilingRappen: beyond(w) } : {}),
    minutes: w.minutes,
    entryCount: w.entryCount,
    oldestEntryDate: w.oldestDay,
    oldestEntryAgeDays: w.oldestDay === null ? null : Math.max(0, Math.round((asOfMs - Date.parse(`${w.oldestDay}T00:00:00Z`)) / 86400000)),
  }));
  const totals = totalsByCurrency(wipRows.map((w) => ({ currency: w.currency, value: w.wipRappen })));
  return ok({ rows: wipRows, totals, totalRappen: singleTotal(totals), asOf });
}

/**
 * What closing a project leaves to bill (US-B02.10): approved hours nobody billed, by currency, and the open billable
 * expenses. Closing stays free: the hours can be billed from the closed project. The value is shown to `billing.read`.
 */
export function unbilledOnClose(ctx: WorkspaceContext, projectId: string): Record<string, unknown> | undefined {
  const rows = eligibleEntries(ctx, { projectId });
  const openExpenses = openRebillItems(ctx, { projectId }).length;
  if (rows.length === 0 && openExpenses === 0) return undefined;
  const totals = totalsByCurrency(rows.map((row) => ({ currency: row.rate_currency, value: valueOf(ctx, row) })));
  return {
    entryCount: rows.length,
    minutes: rows.reduce((sum, row) => sum + billedMinutesOf(ctx, row), 0),
    openExpenses,
    ...(ctx.capabilities.assert('billing.read').ok ? { totals } : {}),
  };
}

// --- US-B02.35: the Kostendach of the projects -----------------------------------------------------------

/**
 * The projects whose Kostendach an invoice passes as it stands: a person changed the draft, or an addition was
 * withdrawn since. What `billing_generate_invoice` drafts never does; a change by hand is a person's, so it is said, at
 * the change and at the issue, never refused. A pure read. Mandat invoices do not count.
 */
export function pastCeilingWarnings(ctx: WorkspaceContext, documentId: string): unknown[] {
  if (ctx.store.db.prepare('SELECT 1 FROM project WHERE workspace_id = ? AND ceiling_minor IS NOT NULL LIMIT 1').get(ctx.workspaceId) === undefined) return [];
  if (isMandateInvoice(ctx, documentId)) return [];
  const projects = ctx.store.db
    .prepare(
      `SELECT DISTINCT p.id, p.code, p.name, p.currency, p.billing_method, p.ceiling_minor FROM document_line dl
         JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
         JOIN (${HOURS_LINES_SQL}) h ON h.line_id = dl.id
         JOIN project p ON p.id = h.project_id AND p.workspace_id = dl.workspace_id
        WHERE dl.workspace_id = ? AND dl.document_id = ? AND p.ceiling_minor IS NOT NULL AND d.type = 'invoice' AND d.currency = p.currency
        ORDER BY p.code`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, ctx.workspaceId, documentId) as (CeilingProject & { code: string; name: string })[];
  return projects.flatMap((project) => {
    const ceilingMinor = ceilingMinorOf(ctx, project);
    const { billedMinor } = ceilingBilled(ctx, project);
    if (ceilingMinor === null || billedMinor <= ceilingMinor) return [];
    return [{ code: 'past_ceiling', projectId: project.id, projectCode: project.code, projectName: project.name, currency: project.currency, ceilingMinor, billedMinor, pastMinor: billedMinor - ceilingMinor }];
  });
}

/**
 * US-B02.35: lines whose sentence about the Kostendach, as `cut` wrote it, no longer says what the line leaves out. The
 * text is the person's once drafted, so it is never edited here: the save and the issue say it. A sentence somebody
 * reworded is not recognised. A pure read (docs/planning/lane-rulings/kostendach-sentence-design.md).
 */
export function ceilingNotesThatDiffer(ctx: WorkspaceContext, documentId: string): unknown[] {
  const lines = ctx.store.db
    .prepare(
      `SELECT dl.id, dl.position, dl.description, dl.quantity_milli, dl.unit_price_minor, dl.line_total_minor, d.currency
         FROM document_line dl JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
        WHERE dl.workspace_id = ? AND dl.document_id = ? AND d.type = 'invoice' ORDER BY dl.position`,
    )
    .all(ctx.workspaceId, documentId) as { id: string; position: number; currency: string; description: string | null; quantity_milli: number; unit_price_minor: number; line_total_minor: number }[];
  // Known by its words and its amounts, whatever spaces or line breaks a person put around or into it.
  const plain = (text: string): string => text.replace(/\s+/g, ' ');
  const digits = (text: string): string => text.replace(/\D/g, '');
  const AMOUNT = "[A-Z]{3} \\d(?: ?[\\d'’.,])*";
  return lines.flatMap((line) => {
    const leftOutMinor = lineGross(line.quantity_milli, line.unit_price_minor) - line.line_total_minor;
    for (const lang of Object.keys(WORDS) as LineLang[]) {
      const { ceiling, notBilled } = WORDS[lang];
      const said = [...plain(line.description ?? '').matchAll(fixedPattern(`${ceiling} ${AMOUNT} ?: ?(${AMOUNT}) ${notBilled}`, 'g'))].map((m) => m[1] as string);
      if (said.length === 0) continue;
      const is = digits(moneyText(leftOutMinor, line.currency, lang));
      const own = said.every((x) => x.startsWith(line.currency));
      // Two texts joined on one line name two parts: together they have to say what the line leaves out.
      const fits = leftOutMinor >= 0 && own && (said.every((x) => digits(x) === is) || said.reduce((sum, x) => sum + Number(digits(x)), 0) === Number(is));
      return fits ? [] : [{ code: 'ceiling_note_differs', lineId: line.id, position: line.position, says: said.join(', '), leftOutMinor, currency: line.currency }];
    }
    return [];
  });
}

/** The issue of an invoice past the Kostendach: said in the answer, and kept in the project's history. */
export function invoiceIssuedPastCeiling(ctx: WorkspaceContext, documentId: string): unknown[] {
  const past = pastCeilingWarnings(ctx, documentId);
  for (const w of past as { projectId: string }[]) ctx.audit.record({ entityKind: 'project', entityId: w.projectId, action: 'ceiling_passed', actor: ctx.actor, at: ctx.clock.now() });
  return [...past, ...ceilingNotesThatDiffer(ctx, documentId)];
}

/**
 * Where each Kostendach stands: billed (drafts named apart), recorded and not billed, what is left, what the ceiling
 * no longer pays, and the invoices that answered it differently with their reason. One project, or every project that
 * is not closed; `reachedOnly` keeps those at `billing.ceiling_alert_percent`. A pure read.
 */
export function ceilingStatus(ctx: WorkspaceContext, input: { projectId?: string; reachedOnly?: boolean } = {}): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, code, name, status, currency, billing_method, ceiling_minor FROM project
        WHERE workspace_id = ? AND ${input.projectId !== undefined ? 'id = ?' : "status <> 'closed' AND ceiling_minor IS NOT NULL AND COALESCE(is_template, 0) = 0"} ORDER BY code`,
    )
    .all(ctx.workspaceId, ...(input.projectId !== undefined ? [input.projectId] : [])) as (CeilingProject & { code: string; name: string; status: string })[];
  if (input.projectId !== undefined && rows.length === 0) return err('project_not_found', { projectId: input.projectId });
  const percent = getSetting<number>(ctx, 'billing.ceiling_alert_percent');
  const overrides = ctx.store.db.prepare('SELECT invoice_id AS invoiceId, mode, reason, actor, at FROM project_ceiling_override WHERE workspace_id = ? AND project_id = ? ORDER BY at, id');
  const ceilings = rows.flatMap((row) => {
    const standing = ceilingStanding(ctx, row);
    if (standing === null) return [];
    const reached = percent > 0 && standing.usedBp >= percent * 100;
    if (input.reachedOnly === true && !reached) return [];
    return [{ code: row.code, name: row.name, status: row.status, ...standing, reached, overrides: overrides.all(ctx.workspaceId, row.id) }];
  });
  return ok({ ceilings, alertPercent: percent, mode: getSetting<string>(ctx, 'billing.project_ceiling') });
}

// --- why an entry is locked (pj-appr-why, the billing half) --------------------------------------------

/** The invoice an entry is billed on, and its give-backs, for the "why is this locked" read. Tenant-scoped. */
export function entryBillingTrail(ctx: WorkspaceContext, entryId: string): Result {
  const row = ctx.store.db
    .prepare(
      `SELECT te.id, te.status, te.invoice_line_id, d.id AS invoice_id, d.number AS invoice_number, d.status AS invoice_status
         FROM time_entry te
         LEFT JOIN document_line dl ON dl.id = te.invoice_line_id AND dl.workspace_id = te.workspace_id
         LEFT JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
        WHERE te.workspace_id = ? AND te.id = ?`,
    )
    .get(ctx.workspaceId, entryId) as
    | { id: string; status: string; invoice_line_id: string | null; invoice_id: string | null; invoice_number: string | null; invoice_status: string | null }
    | undefined;
  if (row === undefined) return err('entry_not_found', { entryId });
  const releases = ctx.store.db
    .prepare('SELECT cause, invoice_id AS invoiceId, credit_note_id AS creditNoteId, restored_status AS restoredStatus, released_at AS releasedAt FROM time_billing_release WHERE workspace_id = ? AND time_entry_id = ? ORDER BY released_at, id')
    .all(ctx.workspaceId, entryId);
  return ok({
    entryId: row.id,
    status: row.status,
    invoice: row.invoice_id === null ? null : { id: row.invoice_id, number: row.invoice_number, status: row.invoice_status, lineId: row.invoice_line_id },
    releases,
  });
}
