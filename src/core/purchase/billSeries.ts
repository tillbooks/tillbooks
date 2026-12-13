/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.20, rows kr-rec-series, kr-rec-catchup, kr-rec-lead,
 * kr-rec-reference: a recurring supplier bill (rent, leasing, a subscription) that drafts itself each period.
 *
 *  - `createBillSeries` stores the template: supplier, amount, VAT code (chosen on purpose, `none` included, the A17
 *    US-A17.7 chokepoint), account, cadence (monthly, quarterly, yearly), the day of the month, the due days, and an
 *    optional fixed payment reference (a landlord's QRR is kept as is).
 *  - `runDueBillSeries` drafts every period that is due by today plus `bills.recurring_lead_days`. Under
 *    `bills.recurring_mode = post` (human-only) it records and posts instead. Each period is written ONCE: the
 *    `bill_series_period` row is UNIQUE per (series, period), so no period is billed twice by any path.
 *  - A pause stops the drafting; on resume the periods missed during the pause follow `bills.recurring_catch_up`:
 *    `ask` (default) leaves them waiting for `resolve_bill_series_missed`, `all` drafts them, `skip` records them skipped.
 *  - `bills.recurring_reference` (empty by default, off): a pattern for the supplier's invoice number, `{series}`,
 *    `{YYYY}`, `{MM}`, `{Q}`. A generated bill passes every guard a typed one does, the duplicate check included.
 *
 * Money path: append-only (`bill_series_period` is trigger-frozen), idempotent (the period row is the floor), §H-TENANT.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalText } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/settings.js';
import { resolveContactRef } from '../sales/contact.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { createVendorBill, recordExpense, validatePaymentReference } from './vendorBill.js';
import { bookToday } from '../time/day.js';

const CADENCES = ['monthly', 'quarterly', 'yearly'] as const;
type Cadence = (typeof CADENCES)[number];

interface SeriesRow {
  id: string;
  workspace_id: string;
  contact_id: string;
  title: string;
  amount_minor: number;
  currency: string;
  tax_code: string;
  expense_account_id: string;
  cost_center_id: string | null;
  cadence: Cadence;
  day_of_month: number;
  due_days: number;
  start_date: string;
  end_date: string | null;
  payment_reference_kind: string | null;
  payment_reference: string | null;
  status: 'active' | 'paused' | 'ended';
  paused_from: string | null;
  resumed_on: string | null;
  created_by: string;
  created_at: string;
}

function readSeries(ctx: WorkspaceContext, id: unknown): SeriesRow | undefined {
  if (typeof id !== 'string' || id === '') return undefined;
  return ctx.store.db.prepare('SELECT * FROM bill_series WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as SeriesRow | undefined;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** The bill date of each period from the start, up to and including `until`. */
function periodDates(s: SeriesRow, until: string): { period: string; date: string }[] {
  const step = s.cadence === 'monthly' ? 1 : s.cadence === 'quarterly' ? 3 : 12;
  const [y0, m0] = s.start_date.split('-').map(Number) as [number, number];
  const out: { period: string; date: string }[] = [];
  for (let k = 0; k < 600; k++) {
    const total = m0 - 1 + k * step;
    const y = y0 + Math.floor(total / 12);
    const m = (total % 12) + 1;
    const date = `${y}-${pad(m)}-${pad(Math.min(s.day_of_month, 28))}`;
    if (date < s.start_date) continue;
    if (s.end_date !== null && date > s.end_date) break;
    if (date > until) break;
    out.push({ period: `${y}-${pad(m)}`, date });
  }
  return out;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function view(ctx: WorkspaceContext, s: SeriesRow): Record<string, unknown> {
  const periods = ctx.store.db
    .prepare('SELECT period, outcome, vendor_bill_id FROM bill_series_period WHERE workspace_id = ? AND series_id = ? ORDER BY period')
    .all(ctx.workspaceId, s.id) as { period: string; outcome: string; vendor_bill_id: string | null }[];
  const party = resolveContactRef(ctx, s.contact_id);
  return {
    id: s.id,
    vendorId: party?.id ?? s.contact_id,
    vendorName: party?.name ?? null,
    title: s.title,
    amountMinor: s.amount_minor,
    currency: s.currency,
    taxCode: s.tax_code,
    expenseAccountId: s.expense_account_id,
    cadence: s.cadence,
    dayOfMonth: s.day_of_month,
    dueDays: s.due_days,
    startDate: s.start_date,
    endDate: s.end_date,
    status: s.status,
    periods: periods.map((p) => ({ period: p.period, outcome: p.outcome, vendorBillId: p.vendor_bill_id })),
    missedWaiting: missedWaiting(ctx, s),
  };
}

/** The periods that fell into a pause and wait for a decision (`bills.recurring_catch_up = ask`). */
function missedWaiting(ctx: WorkspaceContext, s: SeriesRow): string[] {
  if (s.paused_from === null || s.resumed_on === null) return [];
  const done = new Set(
    (ctx.store.db.prepare('SELECT period FROM bill_series_period WHERE workspace_id = ? AND series_id = ?').all(ctx.workspaceId, s.id) as { period: string }[]).map((r) => r.period),
  );
  return periodDates(s, s.resumed_on)
    .filter((p) => p.date >= (s.paused_from as string) && p.date < (s.resumed_on as string) && !done.has(p.period))
    .map((p) => p.period);
}

// --- create ------------------------------------------------------------------------------------------------

export interface CreateBillSeriesInput {
  vendorId: string;
  title: string;
  amountMinor: number;
  taxCode: string;
  expenseAccountId: string;
  cadence: string;
  dayOfMonth?: number;
  dueDays?: number;
  startDate: string;
  endDate?: string;
  currency?: string;
  costCenterId?: string;
  paymentReferenceKind?: string;
  paymentReference?: string;
  idempotencyKey: string;
}

export function createBillSeries(ctx: WorkspaceContext, input: CreateBillSeriesInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorId, 'vendorId') ??
    requireString(input.title, 'title') ??
    requireString(input.expenseAccountId, 'expenseAccountId') ??
    requireDate(input.startDate, 'startDate') ??
    optionalDate(input.endDate, 'endDate') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.title, 'title');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor' });
  if (!(CADENCES as readonly string[]).includes(input.cadence)) return err('invalid_input', { field: 'cadence', allowed: [...CADENCES] });
  const day = input.dayOfMonth ?? Number(input.startDate.slice(8, 10));
  if (!Number.isSafeInteger(day) || day < 1 || day > 28) return err('invalid_input', { field: 'dayOfMonth', reason: '1 to 28, so every month has the day' });
  const dueDays = input.dueDays ?? 30;
  if (!Number.isSafeInteger(dueDays) || dueDays < 0 || dueDays > 365) return err('invalid_input', { field: 'dueDays' });
  if (input.endDate !== undefined && input.endDate < input.startDate) return err('invalid_input', { field: 'endDate', reason: 'before the start' });
  // US-A17.7: a series without a VAT code is refused at save, `none` is the deliberate "keine MWST".
  if ((typeof input.taxCode !== 'string' || input.taxCode.trim() === '') && vatRegisteredOn(ctx, input.startDate)) {
    return err('needs_tax_code', { field: 'taxCode', hint: 'name the input code the bills carry, or none on purpose' });
  }
  if (input.paymentReferenceKind !== undefined || input.paymentReference !== undefined) {
    const ref = validatePaymentReference(input.paymentReferenceKind ?? null, input.paymentReference ?? null, null);
    if ('ok' in ref) return ref;
  }
  const scopedKey = JSON.stringify(['create_bill_series', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'create_bill_series');
  if (replayed !== undefined) return replayed;
  const vendor = resolveContactRef(ctx, input.vendorId);
  if (vendor === undefined || vendor === null) return err('not_found', { field: 'vendorId', vendorId: input.vendorId });
  const account = ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND id = ? AND archived = 0').get(ctx.workspaceId, input.expenseAccountId);
  if (account === undefined) return err('needs_account', { field: 'expenseAccountId', reason: 'unknown' });
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_bill_series', () => {
    const id = ctx.ids.next('bser');
    ctx.store.db
      .prepare(
        `INSERT INTO bill_series (id, workspace_id, contact_id, title, amount_minor, currency, tax_code, expense_account_id, cost_center_id,
           cadence, day_of_month, due_days, start_date, end_date, payment_reference_kind, payment_reference, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(
        id, ctx.workspaceId, vendor.id, input.title.trim(), input.amountMinor, input.currency ?? 'CHF', input.taxCode.trim() === '' ? 'none' : input.taxCode.trim(),
        input.expenseAccountId, input.costCenterId ?? null, input.cadence, day, dueDays, input.startDate, input.endDate ?? null,
        input.paymentReferenceKind ?? null, input.paymentReference ?? null, ctx.actor, ctx.clock.now(),
      );
    ctx.audit.record({ entityKind: 'bill_series', entityId: id, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ billSeriesId: id, billSeries: view(ctx, readSeries(ctx, id) as SeriesRow) });
  });
}

// --- pause and resume --------------------------------------------------------------------------------------

export function pauseBillSeries(ctx: WorkspaceContext, input: { billSeriesId: string; pause: boolean; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.billSeriesId, 'billSeriesId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (typeof input.pause !== 'boolean') return err('invalid_input', { field: 'pause' });
  const scopedKey = JSON.stringify(['pause_bill_series', input.billSeriesId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'pause_bill_series');
  if (replayed !== undefined) return replayed;
  const s = readSeries(ctx, input.billSeriesId);
  if (s === undefined) return err('not_found', { billSeriesId: input.billSeriesId });
  if (s.status === 'ended') return err('invalid_input', { field: 'billSeriesId', reason: 'ended' });
  if (input.pause && s.status === 'paused') return err('already_paused', { billSeriesId: s.id });
  if (!input.pause && s.status === 'active') return err('not_paused', { billSeriesId: s.id });
  const today = bookToday(ctx);
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'pause_bill_series', () => {
    if (input.pause) {
      ctx.store.db.prepare("UPDATE bill_series SET status = 'paused', paused_from = ?, resumed_on = NULL WHERE workspace_id = ? AND id = ?").run(today, ctx.workspaceId, s.id);
    } else {
      ctx.store.db.prepare("UPDATE bill_series SET status = 'active', resumed_on = ? WHERE workspace_id = ? AND id = ?").run(today, ctx.workspaceId, s.id);
    }
    ctx.audit.record({ entityKind: 'bill_series', entityId: s.id, action: input.pause ? 'pause' : 'resume', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ billSeriesId: s.id, billSeries: view(ctx, readSeries(ctx, s.id) as SeriesRow) });
  });
}

// --- the generator -----------------------------------------------------------------------------------------

function referenceFor(pattern: string, s: SeriesRow, period: string): string | null {
  if (pattern.trim() === '') return null;
  const [y, m] = period.split('-') as [string, string];
  const q = String(Math.floor((Number(m) - 1) / 3) + 1);
  return pattern.replace('{series}', s.title).replace('{YYYY}', y).replace('{MM}', m).replace('{Q}', q).slice(0, 200);
}

function draftPeriod(ctx: WorkspaceContext, s: SeriesRow, p: { period: string; date: string }): Result {
  const mode = getSetting<string>(ctx, 'bills.recurring_mode') ?? 'draft';
  const ref = referenceFor(String(getSetting<string>(ctx, 'bills.recurring_reference') ?? ''), s, p.period);
  const input = {
    vendorId: resolveContactRef(ctx, s.contact_id)?.id ?? s.contact_id,
    billDate: p.date,
    dueDate: addDays(p.date, s.due_days),
    amountMinor: s.amount_minor,
    amountIsGross: true,
    currency: s.currency,
    taxCode: s.tax_code,
    expenseAccountId: s.expense_account_id,
    title: s.title,
    ...(s.cost_center_id !== null ? { costCenterId: s.cost_center_id } : {}),
    ...(ref !== null ? { vendorReference: ref } : {}),
    ...(s.payment_reference_kind !== null ? { paymentReferenceKind: s.payment_reference_kind } : {}),
    ...(s.payment_reference !== null ? { paymentReference: s.payment_reference } : {}),
    // A minted key (K1): the period row is the floor that keeps a period from being written twice.
    idempotencyKey: `bill-series-${ctx.ids.next('bsk')}`,
  };
  return mode === 'post' ? recordExpense(ctx, input as Parameters<typeof recordExpense>[1]) : createVendorBill(ctx, input as Parameters<typeof createVendorBill>[1]);
}

function recordPeriod(ctx: WorkspaceContext, s: SeriesRow, period: string, outcome: 'drafted' | 'posted' | 'skipped', billId: string | null): void {
  ctx.store.db
    .prepare('INSERT INTO bill_series_period (id, workspace_id, series_id, period, outcome, vendor_bill_id, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ctx.ids.next('bsp'), ctx.workspaceId, s.id, period, outcome, billId, ctx.actor, ctx.clock.now());
}

export function runDueBillSeries(ctx: WorkspaceContext, input: { idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['run_due_bill_series', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'run_due_bill_series');
  if (replayed !== undefined) return replayed;
  const today = bookToday(ctx);
  const lead = getSetting<number>(ctx, 'bills.recurring_lead_days') ?? 0;
  const until = addDays(today, lead);
  const catchUp = getSetting<string>(ctx, 'bills.recurring_catch_up') ?? 'ask';
  const mode = getSetting<string>(ctx, 'bills.recurring_mode') ?? 'draft';
  const series = ctx.store.db.prepare("SELECT * FROM bill_series WHERE workspace_id = ? AND status = 'active' ORDER BY created_at, rowid").all(ctx.workspaceId) as SeriesRow[];
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'run_due_bill_series', () => {
    const made: { billSeriesId: string; period: string; vendorBillId: string }[] = [];
    const refused: { billSeriesId: string; period: string; error: string }[] = [];
    const waiting: { billSeriesId: string; periods: string[] }[] = [];
    for (const s of series) {
      const done = new Set(
        (ctx.store.db.prepare('SELECT period FROM bill_series_period WHERE workspace_id = ? AND series_id = ?').all(ctx.workspaceId, s.id) as { period: string }[]).map((r) => r.period),
      );
      const missed = new Set(missedWaiting(ctx, s));
      for (const p of periodDates(s, until)) {
        if (done.has(p.period)) continue;
        if (missed.has(p.period)) {
          if (catchUp === 'skip') {
            recordPeriod(ctx, s, p.period, 'skipped', null);
            continue;
          }
          if (catchUp === 'ask') continue;
        }
        const res = draftPeriod(ctx, s, p);
        if (!res.ok) {
          refused.push({ billSeriesId: s.id, period: p.period, error: String((res as { error: string }).error) });
          continue;
        }
        const billId = (res as unknown as { vendorBillId: string }).vendorBillId;
        recordPeriod(ctx, s, p.period, mode === 'post' ? 'posted' : 'drafted', billId);
        made.push({ billSeriesId: s.id, period: p.period, vendorBillId: billId });
      }
      const stillWaiting = missedWaiting(ctx, s);
      if (stillWaiting.length > 0) waiting.push({ billSeriesId: s.id, periods: stillWaiting });
    }
    return ok({ made, refused, missedWaiting: waiting });
  });
}

/** `bills.recurring_catch_up = ask`: a person decides the periods a pause skipped, all of them at once. */
export function resolveBillSeriesMissed(ctx: WorkspaceContext, input: { billSeriesId: string; decision: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.billSeriesId, 'billSeriesId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (input.decision !== 'draft' && input.decision !== 'skip') return err('invalid_input', { field: 'decision', allowed: ['draft', 'skip'] });
  const scopedKey = JSON.stringify(['resolve_bill_series_missed', input.billSeriesId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'resolve_bill_series_missed');
  if (replayed !== undefined) return replayed;
  const s = readSeries(ctx, input.billSeriesId);
  if (s === undefined) return err('not_found', { billSeriesId: input.billSeriesId });
  const missed = missedWaiting(ctx, s);
  if (missed.length === 0) return err('nothing_missed', { billSeriesId: s.id });
  const dates = new Map(periodDates(s, s.resumed_on as string).map((p) => [p.period, p.date]));
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'resolve_bill_series_missed', () => {
    const made: { period: string; vendorBillId: string | null }[] = [];
    for (const period of missed) {
      if (input.decision === 'skip') {
        recordPeriod(ctx, s, period, 'skipped', null);
        made.push({ period, vendorBillId: null });
        continue;
      }
      const res = draftPeriod(ctx, s, { period, date: dates.get(period) as string });
      if (!res.ok) throw new SeriesAbort(res);
      const billId = (res as unknown as { vendorBillId: string }).vendorBillId;
      recordPeriod(ctx, s, period, (getSetting<string>(ctx, 'bills.recurring_mode') ?? 'draft') === 'post' ? 'posted' : 'drafted', billId);
      made.push({ period, vendorBillId: billId });
    }
    ctx.audit.record({ entityKind: 'bill_series', entityId: s.id, action: `missed_${input.decision}`, actor: ctx.actor, at: ctx.clock.now() });
    return ok({ billSeriesId: s.id, decision: input.decision, periods: made });
  });
}

class SeriesAbort extends Error {
  constructor(readonly result: Result) {
    super('bill_series_abort');
  }
}

export function resolveBillSeriesMissedGuarded(ctx: WorkspaceContext, input: { billSeriesId: string; decision: string; idempotencyKey: string }): Result {
  try {
    return resolveBillSeriesMissed(ctx, input);
  } catch (e) {
    if (e instanceof SeriesAbort) return e.result;
    throw e;
  }
}

export function listBillSeries(ctx: WorkspaceContext, input: { status?: string } = {}): Result {
  if (input.status !== undefined && !['active', 'paused', 'ended'].includes(input.status)) return err('invalid_input', { field: 'status' });
  const rows = (input.status !== undefined
    ? ctx.store.db.prepare('SELECT * FROM bill_series WHERE workspace_id = ? AND status = ? ORDER BY created_at, rowid').all(ctx.workspaceId, input.status)
    : ctx.store.db.prepare('SELECT * FROM bill_series WHERE workspace_id = ? ORDER BY created_at, rowid').all(ctx.workspaceId)) as SeriesRow[];
  return ok({ series: rows.map((s) => view(ctx, s)), total: rows.length });
}
