/**
 * D211, THE AREA FIGURES: one key figure per menu page of one menu area, in one call (`area_figures`).
 *
 * The Studio's area overview pages (`/area/<navId>`) show one figure per page of the area, and the Studio
 * never recounts or sums: every figure here is the ENGINE's. This module computes nothing of its own. Each
 * figure CALLS the source the page itself reads (a dashboard tile, an attention queue's true COUNT, a
 * summary verb, or a COUNT helper that sits next to the owning list and shares its WHERE), and only picks
 * the field. A pure read (P5): no table, no write, no audit row, no event.
 *
 * THE AREAS are the nav groups and parents of the Studio's NAV_TREE (`app/src/app/nav.ts`), and a figure's
 * `navId` is the LEAF it stands for. An area holds only its own children: `lager-group` is its own call,
 * and `master-data` answers one figure, the book value of its Anlagen page. Pages with no sound single figure
 * (`recurring`, `po-versions`, `accounts`, `fx`, `export`, `report-builder`, the registers) carry none.
 *
 * RBAC (A24), per figure, the F00 posture: each figure declares its SOURCE's own read gate (the tile's
 * `requires`, the queue's `readCapability`, the verb's `CAPABILITY_FOR_ACTION` rule), asserted here before
 * the source runs. A figure the caller may not read is ABSENT: not in `figures`, not in `failed`, so the
 * answer says nothing a source verb would refuse. The verb is therefore `ungated('asserted_in_engine')`.
 *
 * P9, honest degradation: a source that refuses (`ok:false`, a tile degraded to its module code such as
 * `needs_projects`) or throws lands in `failed` with its code (`source_failed` for a throw), and never
 * becomes a zero. One failing source never fails the call.
 *
 * §H-TENANT: every source is the owning module's tenant-fenced read; this module issues one query of its
 * own, the workspace's base currency, `workspace_id`-scoped.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { Capability } from '../access/capabilities.js';
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { ATTENTION_PROVIDERS } from '../attention/providers.js';
import type { QueueProvider } from '../attention/types.js';
import { dashboardTile } from './dashboards.js';
import { tileDef } from './tiles.js';
import type { DashboardTile } from './tiles.js';
import { turnoverSummary } from '../settlement/index.js';
import { countDocuments, countQuotes, countSalesOrders } from '../sales/index.js';
import { weightedPipeline } from '../forecast/index.js';
import { countCaptures } from '../purchase/index.js';
import { countPurchaseOrders } from '../purchase/purchaseOrders.js';
import { countPayableOpenItems } from '../banking/index.js';
import {
  countGoodsReceipts,
  countLandedCosts,
  countRequisitions,
  procurementMatchStatus,
  procurementSpendSummary,
} from '../procurement/index.js';
import { reviewStatus } from '../review/index.js';
import { reviewYearOf } from '../review/shared.js';
import { assetNbvSummary, assetReconciliationCheck } from '../assets/index.js';
import { countStocktakeSessions, inventoryAlerts, inventoryValuationStatus } from '../inventory/index.js';
import { countClaims } from '../hr/index.js';
import { bookToday } from '../time/day.js';

// ------------------------------------------------------------------------------------------------
// The answer's shape
// ------------------------------------------------------------------------------------------------

/** The menu areas a call may name: the nav groups and parents of the Studio's NAV_TREE (§H-ENUM). */
export const AREA_FIGURE_AREAS = [
  'overview-cluster',
  'bank',
  'sales',
  'purchasing',
  'accounting',
  'master-data',
  'projects',
  'lager-group',
  'anlagen-group',
] as const;

export type AreaId = (typeof AREA_FIGURE_AREAS)[number];

/** One figure's headline value, in integers only (Rappen, a count, basis points, a period label). */
export type AreaFigureValue =
  | { kind: 'money'; minor: number; currency: string }
  | { kind: 'count'; n: number }
  | { kind: 'percent'; bp: number }
  | { kind: 'period'; period: string /* YYYY-MM, or a MWST period's label */ };

/** The line under the value: a stable machine `code` the Studio words, plus the numbers it needs. */
export interface AreaFigureSub {
  code: string;
  n?: number;
  minor?: number;
  currency?: string;
  period?: string;
  tone?: 'warn';
}

export interface AreaFigure {
  /** The nav LEAF id the figure stands for (`bank-inbox`, `open-items`, `mwst`, ...). */
  navId: string;
  value: AreaFigureValue;
  sub?: AreaFigureSub;
}

/** A figure whose source refused or threw: its code, never a zero. */
export interface AreaFigureFailure {
  navId: string;
  code: string;
}

/** What `area_figures` answers (inside `ok`). */
export interface AreaFiguresPayload {
  area: AreaId;
  asOf: string;
  figures: AreaFigure[];
  failed: AreaFigureFailure[];
}

export interface AreaFiguresInput {
  area: string;
  asOf?: string | undefined;
}

/**
 * The reads this module may not import itself. F00 never reaches the ledger module (the static guard in
 * `test/dashboards/read-only.test.mjs`: no posting path can hide in a dashboard), so A03's period-lock
 * list, a pure SELECT, is handed in by the API layer (`list_period_locks`'s own function).
 */
export interface AreaFigureReaders {
  periodLocks(ctx: WorkspaceContext): Result;
}

// ------------------------------------------------------------------------------------------------
// The per-call environment and the source adapters
// ------------------------------------------------------------------------------------------------

interface Env {
  asOf: string;
  /** The first of `asOf`'s month and of its year. */
  monthStart: string;
  yearStart: string;
  /** `asOf`'s month as `YYYY-MM`. */
  month: string;
  base: string;
  /** One tile read per (tile, window) per call: two figures on one tile share it. */
  tiles: Map<string, Record<string, unknown>>;
  readers: AreaFigureReaders;
}

/** A source's refusal, carried out of a figure's compute to `failed` with the source's own code. */
class SourceRefused {
  constructor(readonly code: string) {}
}

/** The source's payload, or its refusal thrown to the runner (never a zero). */
function got(res: Result): Record<string, unknown> {
  if (!res.ok) throw new SourceRefused(res.error);
  return res as unknown as Record<string, unknown>;
}

function num(payload: Record<string, unknown>, key: string): number {
  const v = payload[key];
  if (typeof v !== 'number') throw new SourceRefused('source_shape');
  return v;
}

/** F00's tile through its own verb (the same figure the Übersicht shows), memoised per call. */
function tileOf(ctx: WorkspaceContext, env: Env, tile: DashboardTile, from: string, to: string): Record<string, unknown> {
  const key = `${tile}|${from}|${to}`;
  const memo = env.tiles.get(key);
  if (memo !== undefined) return memo;
  const res = got(dashboardTile(ctx, { tile, from, to }));
  const t = res.tile as Record<string, unknown>;
  if (t.ok !== true) throw new SourceRefused(typeof t.error === 'string' ? t.error : 'source_failed');
  env.tiles.set(key, t);
  return t;
}

const PROVIDER_BY_QUEUE: ReadonlyMap<string, QueueProvider> = new Map(ATTENTION_PROVIDERS.map((p) => [p.queueId, p]));

function providerOf(queueId: string): QueueProvider {
  const p = PROVIDER_BY_QUEUE.get(queueId);
  if (p === undefined) throw new Error(`D211: attention queue '${queueId}' is not registered`);
  return p;
}

/** A queue's TRUE count (G15's own `count`, never a list length). */
function queueCount(ctx: WorkspaceContext, queueId: string): number {
  return providerOf(queueId).count(ctx);
}

function holdsAll(ctx: WorkspaceContext, caps: readonly Capability[]): boolean {
  return caps.every((c) => ctx.capabilities.assert(c).ok);
}

function money(minor: number, env: Env, currency?: unknown): AreaFigureValue {
  return { kind: 'money', minor, currency: typeof currency === 'string' && currency.length > 0 ? currency : env.base };
}

function count(n: number): AreaFigureValue {
  return { kind: 'count', n };
}

// ------------------------------------------------------------------------------------------------
// The figure definitions
// ------------------------------------------------------------------------------------------------

interface FigureDef {
  readonly navId: string;
  /** The source's own read gate, ALL OF (absent figure when one is missing). */
  requires(): readonly Capability[];
  /** The figure. A source refusal or throw escapes to the runner, which lands it in `failed`. */
  compute(ctx: WorkspaceContext, env: Env): Omit<AreaFigure, 'navId'>;
}

const tileGate = (tile: DashboardTile) => (): readonly Capability[] => {
  const def = tileDef(tile);
  if (def === undefined) throw new Error(`D211: '${tile}' is not a registered dashboard tile`);
  return def.requires;
};
const verbGate = (verb: string) => (): readonly Capability[] => requiredCapabilitiesFor(verb, {});
const queueGate = (queueId: string) => (): readonly Capability[] => [providerOf(queueId).readCapability as Capability];

/** The overdue line under an aging tile: the source's own `detail.overdueMinor`, warned when above zero. */
function overdueSub(t: Record<string, unknown>): AreaFigureSub {
  const detail = (t.detail ?? {}) as Record<string, unknown>;
  const overdue = num(detail, 'overdueMinor');
  return { code: 'overdue', minor: overdue, currency: String(t.currency), ...(overdue > 0 ? { tone: 'warn' as const } : {}) };
}

/** `navId`: one figure of an attention queue, its count with a fixed sub code. */
function queueFigure(navId: string, queueId: string, code: string, warn = false): FigureDef {
  return {
    navId,
    requires: queueGate(queueId),
    compute(ctx) {
      const n = queueCount(ctx, queueId);
      return { value: count(n), sub: { code, ...(warn && n > 0 ? { tone: 'warn' as const } : {}) } };
    },
  };
}

/** `navId`: a COUNT helper beside the list verb `verb` (gated by that verb). */
function countFigure(navId: string, verb: string, code: string, n: (ctx: WorkspaceContext) => number): FigureDef {
  return { navId, requires: verbGate(verb), compute: (ctx) => ({ value: count(n(ctx)), sub: { code } }) };
}

/** The weighted pipeline (C03), shown on both `deals` and `forecast`. */
function pipelineFigure(navId: string): FigureDef {
  return {
    navId,
    requires: verbGate('forecast_weighted_pipeline'),
    compute(ctx, env) {
      const p = got(weightedPipeline(ctx, {}));
      return { value: money(num(p, 'totalWeightedMinor'), env, p.baseCurrency), sub: { code: 'open', n: num(p, 'totalDealCount') } };
    },
  };
}

/** The fixed assets' net book value (H09), on the tile of the Anlagen page. */
function nbvFigure(navId: string): FigureDef {
  return {
    navId,
    requires: verbGate('asset_nbv_summary'),
    compute(ctx, env) {
      const s = got(assetNbvSummary(ctx, { groupBy: 'status' }));
      return { value: money(num(s.grandTotal as Record<string, unknown>, 'sumNbvRappen'), env) };
    },
  };
}

const BANK: readonly FigureDef[] = [
  {
    // A39 via F00's Bankeingang band: the open lines; the sub is the lines a proposal already waits on
    // (the sure proposals plus the lines a pending Vorschlag names, two disjoint counts of the band).
    navId: 'bank-inbox',
    requires: tileGate('bank_inbox'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'bank_inbox', env.asOf, env.asOf);
      return { value: count(num(t, 'open')), sub: { code: 'proposals', n: num(t, 'sure') + num(t, 'vorschlag') } };
    },
  },
  {
    // D185 turnover from every source, net of MWST, this month to date.
    navId: 'umsatz',
    requires: verbGate('turnover_summary'),
    compute(ctx, env) {
      const s = got(turnoverSummary(ctx, { from: env.monthStart, to: env.asOf, top: 0 }));
      return { value: money(num(s.totals as Record<string, unknown>, 'turnoverNetMinor'), env), sub: { code: 'this_month', period: env.month } };
    },
  },
  // A21's Abgleich: the incoming credits no invoice is matched to yet.
  queueFigure('payments', 'qr_match', 'unmatched'),
  {
    // D186 the money on the bank; the sub counts the statement gaps and failed fetches (G15 queues).
    navId: 'bank-accounts',
    requires: tileGate('bank_balance'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'bank_balance', env.asOf, env.asOf);
      const gapQueues = ['bank_statement_gap', 'bank_fetch_failed'].filter((q) => holdsAll(ctx, queueGate(q)()));
      const gaps = gapQueues.reduce((n, q) => n + queueCount(ctx, q), 0);
      return { value: money(num(t, 'valueRappen'), env, t.currency), ...(gaps > 0 ? { sub: { code: 'gap', n: gaps, tone: 'warn' as const } } : {}) };
    },
  },
];

const SALES: readonly FigureDef[] = [
  pipelineFigure('deals'),
  countFigure('quotes', 'quotes_list', 'open', (ctx) => countQuotes(ctx, 'sent')),
  countFigure('sales-orders', 'sales_order_list', 'to_deliver', (ctx) => countSalesOrders(ctx, ['confirmed', 'partially_delivered'])),
  countFigure('documents', 'list_documents', 'drafts', (ctx) => countDocuments(ctx, { status: 'draft' })),
  {
    // A16 via F00's Debitoren tile; the sub is A16's own overdue part.
    navId: 'open-items',
    requires: tileGate('ar_aging'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'ar_aging', env.asOf, env.asOf);
      return { value: money(num(t, 'valueRappen'), env, t.currency), sub: overdueSub(t) };
    },
  },
  // A15's proposed Mahnläufe, waiting for a Freigabe.
  queueFigure('dunning', 'dunning_run', 'ready'),
];

const PURCHASING: readonly FigureDef[] = [
  countFigure('requisitions', 'requisition_list', 'awaiting_approval', (ctx) => countRequisitions(ctx, ['pending_approval'])),
  countFigure('purchasing', 'po_list', 'open', (ctx) => countPurchaseOrders(ctx, ['sent'])),
  countFigure('goods-receipts', 'goods_receipt_list', 'drafts', (ctx) => countGoodsReceipts(ctx, ['draft'])),
  countFigure('landed-costs', 'landed_cost_list', 'drafts', (ctx) => countLandedCosts(ctx, ['draft'])),
  {
    // A17 via F00's Kreditoren tile; the sub is A17's own overdue part.
    navId: 'bills',
    requires: tileGate('ap_aging'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'ap_aging', env.asOf, env.asOf);
      return { value: money(num(t, 'valueRappen'), env, t.currency), sub: overdueSub(t) };
    },
  },
  {
    // I04 via I06: the matches that are not fully matched (partial or overridden), last 365 days.
    navId: 'three-way-match',
    requires: verbGate('procurement_match_status'),
    compute(ctx, env) {
      const s = got(procurementMatchStatus(ctx, { to_date: env.asOf, as_of: env.asOf }));
      const n = Array.isArray(s.exceptions) ? s.exceptions.length : 0;
      return { value: count(n), sub: { code: 'exceptions', ...(n > 0 ? { tone: 'warn' as const } : {}) } };
    },
  },
  countFigure('capture-inbox', 'list_captures', 'to_review', (ctx) => countCaptures(ctx, 'needs_review')),
  {
    // A18: the posted bills still open that a payment run can pick up.
    navId: 'creditor-payments',
    requires: verbGate('list_payable'),
    compute(ctx) {
      return { value: count(num(got(countPayableOpenItems(ctx)), 'n')), sub: { code: 'payable' } };
    },
  },
];

const ACCOUNTING: readonly FigureDef[] = [
  // A25's Markierungen: posted entries whose latest review event is a flag.
  queueFigure('journal', 'review_flag', 'flagged', true),
  {
    // F00's MWST tile: the period it leads with (today, whatever asOf), and whether it is filed.
    navId: 'mwst',
    requires: tileGate('mwst_due'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'mwst_due', env.asOf, env.asOf);
      const detail = (t.detail ?? {}) as Record<string, unknown>;
      const period = typeof detail.period === 'string' ? detail.period : env.month;
      const sub = detail.filed === true ? { code: 'filed' as const } : { code: 'unfiled' as const, tone: 'warn' as const };
      // A return A07 refuses has no sum: the period stands in its place.
      if (t.valueRappen === null) return { value: { kind: 'period', period }, sub };
      return { value: money(num(t, 'valueRappen'), env, t.currency), sub: { ...sub, period } };
    },
  },
  {
    // A03: the last locked period. No lock yet is said as such, never as a period.
    navId: 'periods',
    requires: verbGate('list_period_locks'),
    compute(ctx, env) {
      const locks = got(env.readers.periodLocks(ctx)).locks as { period: string }[];
      const last = locks.map((l) => l.period).sort().pop();
      return last === undefined ? { value: count(0), sub: { code: 'none_locked' } } : { value: { kind: 'period', period: last }, sub: { code: 'locked_through' } };
    },
  },
  {
    // A08 via F00's Reingewinn tile, from 1 January to asOf.
    navId: 'reports',
    requires: tileGate('result'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'result', env.yearStart, env.asOf);
      return { value: money(num(t, 'valueRappen'), env, t.currency), sub: { code: 'since_jan' } };
    },
  },
  {
    // I06: the billed spend over the PO lines ordered since 1 January.
    navId: 'procurement-analytics',
    requires: verbGate('procurement_spend_summary'),
    compute(ctx, env) {
      const s = got(procurementSpendSummary(ctx, { from_date: env.yearStart, to_date: env.asOf }));
      return { value: money(num(s.grand_total as Record<string, unknown>, 'billed_rappen'), env), sub: { code: 'since_jan' } };
    },
  },
  // On the Anlagen page's own tile; its reports beside it would say the same figure again (assets-3).
  nbvFigure('assets'),
  pipelineFigure('forecast'),
  {
    // A25: the posted entries of asOf's business year still open for review, and the flagged ones.
    navId: 'review',
    requires: verbGate('review_status'),
    compute(ctx, env) {
      const s = got(reviewStatus(ctx, { period: reviewYearOf(ctx, env.asOf) }));
      return { value: count(num(s, 'open')), sub: { code: 'flagged', n: num(s, 'flagged'), ...(num(s, 'flagged') > 0 ? { tone: 'warn' as const } : {}) } };
    },
  },
];

const LAGER: readonly FigureDef[] = [
  {
    // D01 via F00's Lagerwert tile, under the books' method.
    navId: 'inventory',
    requires: tileGate('stock_value'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'stock_value', env.asOf, env.asOf);
      return { value: money(num(t, 'valueRappen'), env, t.currency) };
    },
  },
  {
    // J07's valuation status, which asks the reconciliation. A book with several stock accounts has no figure, never a zero.
    navId: 'inventory-valuation',
    requires: verbGate('inventory_valuation_status'),
    compute(ctx, env) {
      const s = got(inventoryValuationStatus(ctx, { as_of: env.asOf }));
      const status = s.status;
      if (status === 'several_stock_accounts') throw new SourceRefused(status);
      const sub: AreaFigureSub =
        status === 'aligned'
          ? { code: 'reconciled' }
          : status === 'entries_open'
            ? { code: 'to_review', n: num(s, 'open_entries') + num(s, 'open_write_downs'), tone: 'warn' }
            : status === 'drift_present'
              ? { code: 'drift', tone: 'warn' }
              : { code: 'never_posted' };
      return { value: money(num(s, 'drift_rappen'), env), sub };
    },
  },
  countFigure('cycle-counts', 'inventory_stocktake_list', 'open', (ctx) => countStocktakeSessions(ctx, ['open', 'review'])),
  {
    // J07's unified alert feed; the sub is its critical count.
    navId: 'inventory-alerts',
    requires: verbGate('inventory_alerts'),
    compute(ctx) {
      const s = got(inventoryAlerts(ctx, {}));
      const n = Array.isArray(s.alerts) ? s.alerts.length : 0;
      const critical = num(s.counts_by_severity as Record<string, unknown>, 'critical');
      return { value: count(n), sub: { code: 'critical', n: critical, ...(critical > 0 ? { tone: 'warn' as const } : {}) } };
    },
  },
];

const ANLAGEN: readonly FigureDef[] = [
  nbvFigure('assets'),
  {
    // H07's hard check for asOf's month: balanced, or the summed absolute difference of the drifting
    // control accounts (a drift is the check's answer, not a failure of the source).
    navId: 'asset-reconciliation',
    requires: verbGate('asset_reconciliation_check'),
    compute(ctx, env) {
      const res = assetReconciliationCheck(ctx, { period: env.month });
      if (res.ok) return { value: money(0, env), sub: { code: 'reconciled' } };
      if (res.error !== 'reconciliation_drift') throw new SourceRefused(res.error);
      const accounts = (res as unknown as { accounts?: { deltaRappen: number }[] }).accounts ?? [];
      const diff = accounts.reduce((s, a) => s + Math.abs(a.deltaRappen), 0);
      return { value: money(diff, env), sub: { code: 'difference', n: accounts.length, tone: 'warn' } };
    },
  },
];

/** Where the book keeps Anlagen under Stammdaten (`assets.menu_place` = `master_data`), its tile carries the book value. */
const MASTER_DATA: readonly FigureDef[] = [
  nbvFigure('assets'),
];

const PROJECTS: readonly FigureDef[] = [
  {
    // B03 via F00's Projektmarge tile.
    navId: 'projects',
    requires: tileGate('project_margin'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'project_margin', env.asOf, env.asOf);
      return { value: money(num(t, 'valueRappen'), env, t.currency) };
    },
  },
  {
    // B01 via F00's Auslastung tile, this month to date. Nothing logged is said as such, never 0 %.
    navId: 'time',
    requires: tileGate('utilisation'),
    compute(ctx, env) {
      const t = tileOf(ctx, env, 'utilisation', env.monthStart, env.asOf);
      const bp = t.valueBp;
      return typeof bp === 'number' ? { value: { kind: 'percent', bp }, sub: { code: 'billable', period: env.month } } : { value: count(0), sub: { code: 'nothing_logged', period: env.month } };
    },
  },
  // E02: the caller's open expense claims (submitted or approved, not yet reimbursed), self-scoped.
  countFigure('personal', 'expense_claim_list', 'open', (ctx) => countClaims(ctx, ['submitted', 'approved'])),
];

/** The figures of each area, in the nav order of its leaves. */
export const AREA_FIGURE_DEFS: Readonly<Record<AreaId, readonly FigureDef[]>> = {
  'overview-cluster': [],
  bank: BANK,
  sales: SALES,
  purchasing: PURCHASING,
  accounting: ACCOUNTING,
  'master-data': MASTER_DATA,
  projects: PROJECTS,
  'lager-group': LAGER,
  'anlagen-group': ANLAGEN,
};

// ------------------------------------------------------------------------------------------------
// The verb
// ------------------------------------------------------------------------------------------------

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDay(day: string): boolean {
  if (!ISO_DATE.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function isArea(x: unknown): x is AreaId {
  return typeof x === 'string' && (AREA_FIGURE_AREAS as readonly string[]).includes(x);
}

function baseCurrencyOf(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined;
  return row?.base_currency ?? 'CHF';
}

/**
 * `area_figures`: every permitted figure of one area. `asOf` defaults to today by the injected clock, the
 * day the dashboards read (`dashboard_overview`'s own `today`).
 */
export function areaFigures(ctx: WorkspaceContext, input: AreaFiguresInput, readers: AreaFigureReaders): Result {
  if (!isArea(input.area)) return err('unknown_area', { area: input.area, known: [...AREA_FIGURE_AREAS] });
  const asOf = input.asOf ?? bookToday(ctx);
  if (typeof asOf !== 'string' || !isRealDay(asOf)) return err('invalid_input', { field: 'asOf', expected: 'YYYY-MM-DD' });

  const env: Env = {
    asOf,
    monthStart: `${asOf.slice(0, 7)}-01`,
    yearStart: `${asOf.slice(0, 4)}-01-01`,
    month: asOf.slice(0, 7),
    base: baseCurrencyOf(ctx),
    tiles: new Map(),
    readers,
  };
  const figures: AreaFigure[] = [];
  const failed: AreaFigureFailure[] = [];
  for (const def of AREA_FIGURE_DEFS[input.area]) {
    // The gate first: a figure the caller may not read leaves no trace, not even a failure.
    if (!holdsAll(ctx, def.requires())) continue;
    try {
      figures.push({ navId: def.navId, ...def.compute(ctx, env) });
    } catch (e) {
      failed.push({ navId: def.navId, code: e instanceof SourceRefused ? e.code : 'source_failed' });
    }
  }
  const payload: AreaFiguresPayload = { area: input.area, asOf, figures, failed };
  return ok({ ...payload });
}
