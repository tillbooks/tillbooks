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
 *    of entry values. A line is priced `hours x rate` only when A10's `lineTotal` returns exactly that sum
 *    (`billing.line_style = hours_rate`, n9); otherwise it is qty 1 at the summed value, hours and rate in its text.
 *  - THE LINE BOOKS RIGHT (D239 P1). Each entry resolves its account (the activity item's, else
 *    `billing.time_revenue_account`, 3400 for new books) and its VAT code (the activity's, else the account's
 *    default; AUSLAND0 for a customer abroad, MWSTG Art. 8 Abs. 1); a VAT-registered book never bills an hour
 *    without a code (`vat_code_missing`). A line never merges two projects, accounts, codes, VAT rates or (priced
 *    by the hour) two rates, and names its service period from its entries' Swiss days (MWSTG Art. 26 Abs. 2
 *    lit. c).
 *  - §H-TENANT. Every read and write scopes to `ctx.workspaceId`.
 *
 * THE TX-ATOMICITY DISCIPLINE: `ctx.store.tx` and `rememberIdempotent` roll back ONLY on a throw. Every refusable
 * condition is pre-checked as a pure READ before any write; the in-transaction failures THROW `BillingAbort` and
 * are translated outside.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { entryValueMinor, billedMinutesOf } from '../time/index.js';
import { workDayOf, throughDayUtc, dayStartUtc } from '../time/day.js';
import { resolveTax } from '../vat/index.js';
import { isVatRegisteredBook, hasTaxCode } from '../vat/generatedLineTax.js';
import { createDocument, passWarnings } from '../sales/document.js';
import type { DocumentLineInput } from '../sales/document.js';
import { getSetting } from '../settings/settings.js';
import { mandateCoverage } from '../retainers/coverage.js';
import { isMandateInvoice } from '../retainers/voidDraft.js';
import { claimTimeEntries, type TimeClaim } from '../time/claim.js';
import {
  captureRebill,
  openRebillItems,
  outputCodeAtPurchaseRate,
  rebillPriceOf,
  rebillSource,
  releaseRebillOnLines,
  type RebillItem,
} from './rebill.js';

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

  interface PreviewEntry { id: string; startedAt: string; day: string; userId: string; itemId: string | null; minutes: number; billedMinutes: number; notes: string | null; status: string; valueRappen: number }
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
  }).map((item) => ({ ...item, priceMinor: rebillPriceOf(ctx, item).totalMinor }));
  const expenseTotals = totalsByCurrency(expenses.map((x) => ({ currency: x.currency, value: x.priceMinor })));
  return ok({
    groups,
    totals,
    totalRappen: singleTotal(totals),
    entryCount: rows.length,
    expenses,
    expenseTotals,
    drafts: draftsHoldingHours(ctx, input.contactId),
    credited: creditNotesHoldingHours(ctx, input.contactId),
  });
}

/**
 * US-B02.12 (pj-bill-release-ui): the DRAFT invoices that hold hours, so the person can give them back by hand.
 * One row per draft: its number (null while a draft), contact, the count and the integer sum of its entries.
 */
function draftsHoldingHours(ctx: WorkspaceContext, contactId?: string): { invoiceId: string; contactId: string | null; currency: string; entryCount: number; valueRappen: number }[] {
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
  const byDoc = new Map<string, { invoiceId: string; contactId: string | null; currency: string; entryCount: number; valueRappen: number }>();
  for (const r of rows) {
    let d = byDoc.get(r.invoiceId);
    if (d === undefined) {
      d = { invoiceId: r.invoiceId, contactId: r.contactId, currency: r.currency, entryCount: 0, valueRappen: 0 };
      byDoc.set(r.invoiceId, d);
    }
    d.entryCount += 1;
    d.valueRappen += entryValueMinor(billedMinutesOf(ctx, { minutes: r.minutes, billable_minutes: r.bm }), r.rate_minor);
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
  registered: boolean;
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
  const registered = isVatRegisteredBook(ctx);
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
    registered,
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

/** pj-acct-revenue, pj-acct-vat-line, pj-acct-vat-place: one entry's account and code. */
function lineFactsOf(r: Resolver, row: { item_id?: string | null }): LineFacts {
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
  if (r.abroad && r.registered && r.abroadCode !== null) taxCode = r.abroadCode;
  return { itemId: item === undefined ? null : itemId, overrideAccountId, accountNumber: account?.number ?? null, taxCode };
}

// --- line words (pj-bill-text, pj-bill-lang) ---------------------------------------------------------

type LineLang = 'de' | 'fr' | 'it' | 'en';

const WORDS: Record<LineLang, { work: string; unit: string; at: string; ref: string; fee: string; rest: string }> = {
  de: { work: 'Arbeitszeit', unit: 'Std.', at: 'à', ref: 'Ihre Referenz', fee: 'Pauschalhonorar', rest: 'Resthonorar' },
  fr: { work: 'Temps de travail', unit: 'h', at: 'à', ref: 'Votre référence', fee: 'Honoraires forfaitaires', rest: 'Solde des honoraires' },
  it: { work: 'Tempo di lavoro', unit: 'ore', at: 'a', ref: 'Vostro riferimento', fee: 'Onorario forfettario', rest: 'Saldo onorario' },
  en: { work: 'Working time', unit: 'h', at: 'at', ref: 'Your reference', fee: 'Fixed fee', rest: 'Remaining fee' },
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
  actor?: string;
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

  const rows = ids.map((id) => eligibleById.get(id) as BillableRow);

  const mixed = rows.filter((r) => r.project_contact_id !== contactId).map((r) => r.id);
  if (mixed.length > 0) return err('mixed_contacts', { entryIds: mixed, contactId });

  const currencies = [...new Set([...rows.map((r) => r.rate_currency), ...rebillItems.map((x) => x.currency)])];
  if (currencies.length > 1) return err('currency_mismatch', { entryIds: rows.map((r) => r.id), currencies });
  const currency = currencies[0] as string;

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
    const facts = lineFactsOf(resolver, row);
    const day = workDayOf(ctx, row.started_at);
    if (facts.taxCode === null && resolver.registered) {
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
  const baseFacts = lineFactsOf(resolver, {});
  interface ExpenseLine { item: RebillItem; quantityMilli: number; unitPriceMinor: number; totalMinor: number; taxCode: string | null; overrideAccountId: string | null }
  const expenseLines: ExpenseLine[] = [];
  const uncoded: { source: string; id: string }[] = [];
  for (const item of rebillItems) {
    const priced = rebillPriceOf(ctx, item);
    let taxCode: string | null;
    if (item.passThrough) taxCode = notTaxable?.code ?? null;
    else {
      const withHours = lineGroups.find((g) => g.projectId === item.projectId)?.facts.taxCode ?? baseFacts.taxCode;
      taxCode = vatMode === 'purchase_rate' ? (outputCodeAtPurchaseRate(ctx, item.purchaseTaxCode) ?? withHours) : withHours;
      if (resolver.abroad && resolver.registered && resolver.abroadCode !== null) taxCode = resolver.abroadCode;
      if (taxCode === null && resolver.registered) uncoded.push({ source: item.source, id: item.id });
    }
    if (taxCode !== null) {
      const resolved = resolver.rateOf(taxCode, item.day);
      if (!resolved.ok) return resolved;
    }
    expenseLines.push({ item, ...priced, taxCode, overrideAccountId: baseFacts.overrideAccountId });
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

  const run = (): Result => {
    const lines: (DocumentLineInput & { _group: LineGroup })[] = lineGroups.map((g) => {
      // pj-bill-text (e7, n9): hours x rate only when exact: one rate, a three-decimal quantity, and A10's
      // lineTotal returning the entries' integer sum. Otherwise qty 1 at the sum, hours and rate in the text.
      const rate = g.rates.size === 1 ? ([...g.rates][0] as number) : null;
      const qtyExact = (g.billedMinutes * 1000) % 60 === 0;
      const qtyMilli = qtyExact ? (g.billedMinutes * 1000) / 60 : 0;
      const exact = style === 'hours_rate' && rate !== null && qtyExact && qtyMilli > 0 && Math.round((qtyMilli * rate) / 1000) === g.valueRappen;
      return {
        description: describe(g, exact),
        quantityMilli: exact ? qtyMilli : 1000,
        unitPriceMinor: exact ? (rate as number) : g.valueRappen,
        taxCode: g.facts.taxCode,
        ...(g.facts.itemId !== null ? { itemId: g.facts.itemId } : {}),
        // pj-bill-supply (MWSTG Art. 26 Abs. 2 lit. c): the line's service period from its entries' Swiss days.
        supplyDate: g.firstDay,
        ...(g.lastDay !== g.firstDay ? { supplyPeriodEnd: g.lastDay } : {}),
        _group: g,
      };
    });
    const notes = refs.length > 0 ? `Zeitabrechnung, ${words.ref}: ${refs.join(', ')}` : 'Zeitabrechnung';
    const expenseInputs: DocumentLineInput[] = expenseLines.map((x) => ({
      description: x.item.unitLabel !== undefined ? `${x.item.description} (${x.item.unitLabel})` : x.item.description,
      quantityMilli: x.quantityMilli,
      unitPriceMinor: x.unitPriceMinor,
      taxCode: x.taxCode,
      supplyDate: x.item.day,
    }));
    const created = createDocument(ctx, {
      type: 'invoice',
      contactId,
      currency,
      lines: [...lines.map(({ _group: _g, ...line }) => line), ...expenseInputs],
      notes,
      overrideReason: 'Fortsetzung: Zeitabrechnung erfasster Stunden',
    });
    if (!created.ok) throw new BillingAbort(created);
    const invoice = created as unknown as { document: { id: string }; lines: { id: string }[] };
    const invoiceId = invoice.document.id;
    const lineIds: string[] = [];
    const billedEntryIds: string[] = [];
    const claims: TimeClaim[] = [];
    const stamp = ctx.store.db.prepare('UPDATE document_line SET account_override_id = ? WHERE workspace_id = ? AND id = ?');
    const lineReport: unknown[] = [];
    lines.forEach((line, index) => {
      const lineId = invoice.lines[index]?.id;
      if (lineId === undefined) throw new BillingAbort(err('invoice_line_missing', { position: index + 1 }));
      const g = line._group;
      lineIds.push(lineId);
      if (g.facts.itemId === null && g.facts.overrideAccountId !== null) stamp.run(g.facts.overrideAccountId, ctx.workspaceId, lineId);
      for (const entryId of g.entryIds) {
        claims.push({ entryId, invoiceLineId: lineId });
        billedEntryIds.push(entryId);
      }
      lineReport.push({
        lineId,
        projectId: g.projectId,
        entryIds: g.entryIds,
        valueRappen: g.valueRappen,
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
      if (x.overrideAccountId !== null) stamp.run(x.overrideAccountId, ctx.workspaceId, lineId);
      const list = bySource.get(x.item.source) ?? [];
      list.push({ id: x.item.id, invoiceLineId: lineId });
      bySource.set(x.item.source, list);
      billedExpenses.push({ source: x.item.source, id: x.item.id, lineId });
    });
    for (const [name, list] of bySource) {
      const taken = rebillSource(name)?.claim(ctx, list) ?? list.map((l) => l.id);
      if (taken.length > 0) throw new BillingAbort(err('already_billed', { items: taken.map((id) => ({ source: name, id })), reason: 'these expenses were billed by another draft since they were read; nothing was drafted' }));
    }
    return ok({ invoiceId, lineIds, billedEntryIds, billedExpenses, totalRappen, currency, lines: lineReport, ...passWarnings(created) });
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

export type ReleaseCause = 'manual' | 'draft_cancel' | 'draft_rewrite' | 'credit_note';

/**
 * Critic 2511 (area 09, finding 1): a document that carries live Mandat draws, as a SQL condition on `doc` (a
 * document id column) in the workspace column `ws`. Hours a Mandat drew stay billed whatever corrects the invoice
 * (the draws stay live, so a give-back would bill them twice); the correction is the credit note plus a manual
 * invoice. Every give-back of billed time reads this, here at the chokepoint and in the lists that offer one.
 */
function mandateDocSql(ws: string, doc: string): string {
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
      `SELECT te.id, te.invoice_line_id, te.billed_from_status FROM time_entry te
        WHERE te.workspace_id = ? AND te.status = 'billed' AND te.invoice_line_id IN (${lineIds.map(() => '?').join(', ')})
          AND NOT EXISTS (
            SELECT 1 FROM document_line gl
             WHERE gl.workspace_id = te.workspace_id AND gl.id = te.invoice_line_id AND ${mandateDocSql('gl.workspace_id', 'gl.document_id')})`,
    )
    .all(ctx.workspaceId, ...lineIds) as { id: string; invoice_line_id: string; billed_from_status: string | null }[];
  const now = ctx.clock.now();
  const revert = ctx.store.db.prepare(
    "UPDATE time_entry SET status = ?, invoice_line_id = NULL, billed_from_status = NULL, updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'billed'",
  );
  const audit = ctx.store.db.prepare(
    `INSERT INTO time_billing_release (id, workspace_id, time_entry_id, invoice_id, invoice_line_id, credit_note_id, cause, restored_status, released_at, actor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const released: string[] = [];
  for (const row of rows) {
    const restored = row.billed_from_status === 'locked' ? 'locked' : 'approved';
    if (revert.run(restored, now, ctx.workspaceId, row.id).changes !== 1) continue;
    audit.run(
      ctx.ids.next('time_billing_release'),
      ctx.workspaceId,
      row.id,
      extra.invoiceId ?? null,
      row.invoice_line_id,
      extra.creditNoteId ?? null,
      cause,
      restored,
      now,
      extra.actor ?? null,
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
    return ok({ creditNoteId, invoiceId, releasedEntryIds: released, releasedCount: released.length, partialLines: partial });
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
    .prepare('SELECT credited_line_position, quantity_milli, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ? AND credited_line_position IS NOT NULL')
    .all(ctx.workspaceId, credit.id) as { credited_line_position: number; quantity_milli: number; unit_price_minor: number }[];
  const creditedByPosition = new Map<number, number>();
  for (const l of creditLines) {
    const gross = Math.abs(Math.round((l.quantity_milli * l.unit_price_minor) / 1000));
    creditedByPosition.set(l.credited_line_position, (creditedByPosition.get(l.credited_line_position) ?? 0) + gross);
  }
  const invoiceLines = ctx.store.db
    .prepare('SELECT id, position, quantity_milli, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ?')
    .all(ctx.workspaceId, invoiceId) as { id: string; position: number; quantity_milli: number; unit_price_minor: number }[];
  const full: string[] = [];
  const partial: number[] = [];
  for (const line of invoiceLines) {
    const credited = creditedByPosition.get(line.position);
    if (credited === undefined) continue;
    const gross = Math.abs(Math.round((line.quantity_milli * line.unit_price_minor) / 1000));
    if (credited >= gross) full.push(line.id);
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
}

/**
 * US-B02.10 under `ask`: the issued credit notes whose fully credited lines still hold billed hours, so the
 * person decides (the preview lists them). Empty under `never` and `always`.
 */
function creditNotesHoldingHours(ctx: WorkspaceContext, contactId?: string): { creditNoteId: string; invoiceId: string; contactId: string | null; entryCount: number }[] {
  if (getSetting<string>(ctx, 'billing.credit_note_time') !== 'ask') return [];
  const notes = ctx.store.db
    .prepare(
      `SELECT DISTINCT cn.id AS id, cn.contact_id AS contactId FROM document cn
         JOIN document_line dl ON dl.document_id = cn.credited_document_id AND dl.workspace_id = cn.workspace_id
         JOIN time_entry te ON te.invoice_line_id = dl.id AND te.workspace_id = dl.workspace_id AND te.status = 'billed'
        WHERE cn.workspace_id = ? AND cn.type = 'credit_note' AND cn.status NOT IN ('draft', 'cancelled')
          AND NOT ${mandateDocSql('cn.workspace_id', 'cn.credited_document_id')}
          ${contactId !== undefined ? 'AND cn.contact_id = ?' : ''}`,
    )
    .all(ctx.workspaceId, ...(contactId !== undefined ? [contactId] : [])) as { id: string; contactId: string | null }[];
  const out: { creditNoteId: string; invoiceId: string; contactId: string | null; entryCount: number }[] = [];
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
    if (count > 0) out.push({ creditNoteId: n.id, invoiceId, contactId: n.contactId, entryCount: count });
  }
  return out;
}

// --- the A10 draft-line hook (pj-use-draft-cancel, pj-use-duplicate) ----------------------------------

interface CapturedLine {
  lineId: string;
  position: number;
  description: string | null;
  unitPriceMinor: number;
  accountOverrideId: string | null;
  entryIds: string[];
  rebill: { source: string; id: string }[];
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
    .prepare('SELECT id, position, description, unit_price_minor, account_override_id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as { id: string; position: number; description: string | null; unit_price_minor: number; account_override_id: string | null }[];
  if (lines.length === 0) return [];
  const ids = lines.map((l) => l.id);
  const entries = ctx.store.db
    .prepare(`SELECT id, invoice_line_id FROM time_entry WHERE workspace_id = ? AND status = 'billed' AND invoice_line_id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`)
    .all(ctx.workspaceId, ...ids) as { id: string; invoice_line_id: string }[];
  const rebill = captureRebill(ctx, ids);
  return lines
    .map((l) => ({
      lineId: l.id,
      position: l.position,
      description: l.description,
      unitPriceMinor: l.unit_price_minor,
      accountOverrideId: l.account_override_id,
      entryIds: entries.filter((e) => e.invoice_line_id === l.id).map((e) => e.id),
      rebill: rebill.filter((r) => r.invoiceLineId === l.id).map((r) => ({ source: r.source, id: r.id })),
    }))
    .filter((l) => l.entryIds.length > 0 || l.rebill.length > 0);
}

/**
 * After a draft's lines were rewritten (new ids): what each old line carried follows the new line with the same
 * text (the same position first, then any), else the line at the same position with the same price; an old line
 * with no match gives its hours and expenses back. Returns a `time_released` warning when anything went back.
 */
export function repointDraftHours(ctx: WorkspaceContext, documentId: string, captured: unknown): unknown[] {
  const old = Array.isArray(captured) ? (captured as CapturedLine[]) : [];
  if (old.length === 0) return [];
  const lines = ctx.store.db
    .prepare('SELECT id, position, description, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as { id: string; position: number; description: string | null; unit_price_minor: number }[];
  const claimed = new Set<string>();
  const moveEntry = ctx.store.db.prepare("UPDATE time_entry SET invoice_line_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'billed'");
  const stamp = ctx.store.db.prepare('UPDATE document_line SET account_override_id = ? WHERE workspace_id = ? AND id = ?');
  const now = ctx.clock.now();
  const toRelease: string[] = [];
  const expensesBack: { source: string; id: string }[] = [];
  for (const o of old) {
    const free = (l: (typeof lines)[number]) => !claimed.has(l.id);
    const match =
      lines.find((l) => free(l) && l.position === o.position && l.description === o.description) ??
      lines.find((l) => free(l) && l.description === o.description) ??
      lines.find((l) => free(l) && l.position === o.position && l.unit_price_minor === o.unitPriceMinor);
    if (match === undefined) {
      toRelease.push(o.lineId);
      expensesBack.push(...o.rebill);
      continue;
    }
    claimed.add(match.id);
    for (const entryId of o.entryIds) moveEntry.run(match.id, now, ctx.workspaceId, entryId);
    for (const r of o.rebill) rebillSource(r.source)?.repoint(ctx, r.id, match.id);
    if (o.accountOverrideId !== null) stamp.run(o.accountOverrideId, ctx.workspaceId, match.id);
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

export function duplicateHoursWarnings(ctx: WorkspaceContext, sourceId: string): unknown[] {
  const n = billedEntryCount(ctx, sourceId);
  return n > 0 ? [{ code: 'time_already_billed', count: n, reason: 'the copy carries no hours: they stay billed on the original' }] : [];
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
): Result {
  const resolver = makeResolver(ctx, project.contact_id);
  const facts = lineFactsOf(resolver, {});
  if (facts.taxCode === null && resolver.registered) {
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
      overrideReason: 'Fortsetzung: Honorar eines Projekts',
    });
    if (!created.ok) throw new BillingAbort(created);
    const invoice = created as unknown as { document: { id: string }; lines: { id: string }[] };
    const lineId = invoice.lines[0]?.id as string;
    if (facts.overrideAccountId !== null) {
      ctx.store.db.prepare('UPDATE document_line SET account_override_id = ? WHERE workspace_id = ? AND id = ?').run(facts.overrideAccountId, ctx.workspaceId, lineId);
    }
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
  );
}

export interface MilestoneFeeInput {
  phaseId?: string;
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

  const asOfMs = Date.parse(`${asOf}T00:00:00Z`);
  const wipRows = [...byProject.values()].map((w) => ({
    projectId: w.projectId,
    contactId: w.contactId,
    currency: w.currency,
    wipRappen: w.wipRappen,
    minutes: w.minutes,
    entryCount: w.entryCount,
    oldestEntryDate: w.oldestDay,
    oldestEntryAgeDays: w.oldestDay === null ? null : Math.max(0, Math.round((asOfMs - Date.parse(`${w.oldestDay}T00:00:00Z`)) / 86400000)),
  }));
  const totals = totalsByCurrency(wipRows.map((w) => ({ currency: w.currency, value: w.wipRappen })));
  return ok({ rows: wipRows, totals, totalRappen: singleTotal(totals), asOf });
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
