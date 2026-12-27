/**
 * C03, Prognose (`/forecast`): the read-only forecasting lens over the C01 pipeline.
 *
 * FOUR READS, NO WRITES. The surface renders `forecast_weighted_pipeline` (with the Gruppierung
 * switch: stage/month/quarter plus any confirmed select/multiselect custom field on `deal`, read
 * from G00), the KPI strip (`forecast_sales_kpis` over the trailing twelve months), the per-month
 * revenue forecast (`forecast_revenue`, three labelled components so the composition is visible),
 * and the vs-actual reconciliation (`forecast_vs_actual`, the signed figure AND a direction word,
 * never colour alone). It calls not one write verb: C03 is a pure read model (P5) and this surface honours it.
 *
 * DATA HONESTY. `sample: 0` KPIs render as "–" with "Zu wenig Daten", never a fake 0 % (a zero
 * conversion rate is a claim, and one the engine did not make). The help says that a forecast is no accounting figure:
 * only the vs-actual Ist column is posted A08 revenue (owner, orders-2, 22.12.2026: one title, no sentence on the page).
 * FX-excluded quotes render as a warn-Status list, so a degraded total says what it excludes.
 *
 * Round 2 (D137): the four-step horizon is a Segmented control (K-11; Gruppierung stays a Select,
 * it grows with the custom fields); the exclusions are Status words and the delta loses its
 * triangle dingbat, its word carries the direction (K-22); a failed read says so (K-35); months
 * read as words (K-38); every figure outside a DataTable is `.t-money` (tabular, never wrapped).
 *
 * ONE HEAD (orders-2): the page that holds this tab draws the head and places the parts this surface hands it: the
 * weighted sum beside the title, horizon and view beside the tabs, every other choice behind the gear. The Monate view
 * is one card per month with its count and its sum; the figures and tables are the Tabelle view.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE AND NOT THE ENFORCEMENT (the standing Studio rule):
 * the engine gates every forecast verb on `read_books`, and a denial renders the shared padlock
 * panel, never an empty forecast that looks like "no deals exist".
 */
import { useCallback, useEffect, useId, useMemo, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { MonthField } from '../../components/MonthField';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';
import { SizedBox, SizedBoxes } from '../../components/SizedBoxes';
import { Status } from '../../components/Status';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { usePref } from '../../lib/prefs';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { usePhone } from '../Projects/usePhone';
import './Forecast.css';
import { addDays, bookThisMonth, bookToday } from '../../lib/bookDay';

interface PipelineRow {
  key: string;
  label: string;
  dealCount: number;
  valueBaseMinor: number;
  weightedMinor: number;
}

interface PipelineModel {
  groupBy: string;
  rows: PipelineRow[];
  totalDealCount: number;
  totalValueBaseMinor: number;
  totalWeightedMinor: number;
  baseCurrency: string;
}

interface KpiModel {
  conversionRateBp: number | null;
  avgDealSizeMinor: number | null;
  avgCycleDays: number | null;
  sample: number;
  baseCurrency: string;
  /** D235 W3 (US-C03.10, lost-report): lost deals counted and valued by reason. */
  lostReasons?: { reason: string; count: number; valueBaseMinor: number }[];
}

/** D235 W3 (US-C03.10, fc-conversion): the share of deals leaving each stage forward. */
interface ConversionModel {
  stages: { stageId: string; name: string; sample: number; forwardCount: number; forwardRateBp: number | null }[];
  createdCount: number;
  wonCount: number;
  pipelineToCloseBp: number | null;
}

const bp = (value: number | null): string => (value === null ? '–' : `${(value / 100).toFixed(1)} %`);

interface RevenueRow {
  periodKey: string;
  weightedOpenMinor: number;
  wonUninvoicedMinor: number;
  openQuotesMinor: number;
  /** D235 W3 (US-C03.8): confirmed orders not yet invoiced; absent from an older engine. */
  ordersUninvoicedMinor?: number;
  totalMinor: number;
}

interface RevenueModel {
  rows: RevenueRow[];
  totalMinor: number;
  totalOpenQuotesMinor: number;
  totalOrdersUninvoicedMinor: number;
  excluded: { quoteId?: string; salesOrderId?: string; reason: string }[];
  baseCurrency: string;
  /** D235 W5 (US-C03.9, fc-board): the open deals the weighted figures are made of, by period. */
  openDeals: { dealId: string; title: string; periodKey: string; weightedMinor: number; expectedCloseOn: string | null }[];
}

interface VsActualModel {
  actualRevenueMinor: number;
  wonInPeriodMinor: number;
  deltaMinor: number;
  wonNotInvoicedMinor: number;
  invoicedWithoutDealMinor: number;
  sample: number;
  baseCurrency: string;
}

/** Read a payload defensively: a shape this surface cannot read is a failed READ (the Deals rule). */
function parsePipeline(body: unknown): PipelineModel | null {
  const b = body as Record<string, unknown> | null;
  if (b === null || typeof b !== 'object' || !Array.isArray(b.rows)) return null;
  if (typeof b.totalWeightedMinor !== 'number' || typeof b.baseCurrency !== 'string') return null;
  return {
    groupBy: typeof b.groupBy === 'string' ? b.groupBy : 'stage',
    rows: (b.rows as PipelineRow[]).filter((r) => typeof r?.key === 'string'),
    totalDealCount: typeof b.totalDealCount === 'number' ? b.totalDealCount : 0,
    totalValueBaseMinor: typeof b.totalValueBaseMinor === 'number' ? b.totalValueBaseMinor : 0,
    totalWeightedMinor: b.totalWeightedMinor,
    baseCurrency: b.baseCurrency,
  };
}

function parseRevenue(body: unknown): RevenueModel | null {
  const b = body as Record<string, unknown> | null;
  if (b === null || typeof b !== 'object' || !Array.isArray(b.rows)) return null;
  return {
    rows: (b.rows as RevenueRow[]).filter((r) => typeof r?.periodKey === 'string'),
    totalMinor: typeof b.totalMinor === 'number' ? b.totalMinor : 0,
    totalOpenQuotesMinor: typeof b.totalOpenQuotesMinor === 'number' ? b.totalOpenQuotesMinor : 0,
    totalOrdersUninvoicedMinor: typeof b.totalOrdersUninvoicedMinor === 'number' ? b.totalOrdersUninvoicedMinor : 0,
    excluded: Array.isArray(b.excluded) ? (b.excluded as { quoteId?: string; salesOrderId?: string; reason: string }[]) : [],
    baseCurrency: typeof b.baseCurrency === 'string' ? b.baseCurrency : 'CHF',
    openDeals: Array.isArray(b.openDeals) ? (b.openDeals as RevenueModel['openDeals']).filter((d) => typeof d?.dealId === 'string') : [],
  };
}

/** D235 W5 (US-C03.9): the day of `month` a dragged deal moves to: its own day of month, clamped; the last day when undated. */
export function redate(month: string, previous: string | null): string {
  const [y, m] = month.split('-').map((n) => Number.parseInt(n, 10)) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const day = previous === null ? last : Math.min(Number.parseInt(previous.slice(8, 10), 10) || last, last);
  return `${month}-${String(day).padStart(2, '0')}`;
}

/** D235 W5 (US-C03.9, fc-date-field): the confirmed date fields on `deal` a deal can be placed by. */
function parseDateFields(body: unknown): GroupField[] {
  const defs = (body as { fieldDefs?: unknown })?.fieldDefs;
  if (!Array.isArray(defs)) return [];
  return (defs as { key?: unknown; type?: unknown; labelI18n?: Record<string, string> }[])
    .filter((d): d is { key: string; type: string; labelI18n?: Record<string, string> } => typeof d?.key === 'string' && d.type === 'date')
    .map((d) => ({ key: d.key, label: d.labelI18n?.['de-CH'] ?? d.labelI18n?.en ?? d.key }));
}

interface GroupField {
  key: string;
  label: string;
}

/** Confirmed select/multiselect defs on `deal`, for the Gruppierung switch (G00, read-only). */
function parseGroupFields(body: unknown): GroupField[] {
  const defs = (body as { fieldDefs?: unknown })?.fieldDefs;
  if (!Array.isArray(defs)) return [];
  return defs
    .filter(
      (d): d is { key: string; type: string; labelI18n?: Record<string, string> } =>
        d !== null && typeof d === 'object' && typeof (d as { key?: unknown }).key === 'string',
    )
    .filter((d) => d.type === 'select' || d.type === 'multiselect')
    .map((d) => ({ key: d.key, label: d.labelI18n?.['de-CH'] ?? d.labelI18n?.en ?? d.key }));
}

/** ISO day `days` back from now: the KPI window is the trailing twelve months. */
function isoDaysAgo(days: number): string {
  return addDays(bookToday(), -days);
}

/** The previous CLOSED month ('YYYY-MM'): the default vs-actual period. */
function previousMonth(): string {
  const [y, m] = bookThisMonth().split('-').map(Number) as [number, number];
  return m === 1 ? `${String(y - 1).padStart(4, '0')}-12` : `${String(y).padStart(4, '0')}-${String(m - 1).padStart(2, '0')}`;
}

/** The key figures, in boxes a person sizes by their corner; the widths and the gap are `Forecast.css`'s. */
const KPI_BOXES = (['conversion', 'avg_deal', 'cycle'] as const).map((id) => ({ id, own: 1 as const }));
const HORIZONS = [3, 6, 12, 24] as const;

/** What the forecast hands the page head: the sum beside the title, the two switches beside the tabs, the gear. */
export interface ForecastHead {
  aside?: ReactNode;
  controls: ReactNode;
  gear: ReactNode;
}

/** An amount whose currency already stands in the head of its column or at the sum above it. */
const amountOnly = (minor: number) => formatMoney(minor, '').trim();

type LostReason = NonNullable<KpiModel['lostReasons']>[number];

/** US-C03.10: the lost deals by reason, on the shared list. */
function LostReasons({ rows, currency }: { rows: readonly LostReason[]; currency: string }) {
  const t = useT();
  const columns = useMemo<TableColumn<LostReason>[]>(
    () => [
      { key: 'reason', header: t('forecast.lost.col.reason'), name: true, value: (row) => row.reason },
      { key: 'count', header: t('forecast.lost.col.count'), kind: 'number', value: (row) => row.count },
      { key: 'value', header: t('forecast.lost.col.value'), kind: 'amount', value: (row) => ({ minor: row.valueBaseMinor, currency }) },
    ],
    [t, currency],
  );
  const list = useTableList<LostReason>({ id: 'forecast.lost', columns, rows, rowKey: (row) => row.reason, loads: 'all' });
  return <DataTable list={list} />;
}

/** A table on a phone: the two columns that matter, the others below their row when it is opened. */
function forPhone<Row>(phone: boolean, columns: DataTableColumn<Row>[], keep: readonly string[], label: (row: Row) => string) {
  if (!phone) return { columns };
  const rest = columns.filter((c) => !keep.includes(c.key));
  return {
    columns: columns.filter((c) => keep.includes(c.key)),
    expand: {
      label,
      render: (row: Row) => (
        <dl className="forecast-rest">
          {rest.map((c) => (
            <div key={c.key}>
              <dt>{c.header}</dt>
              <dd className="t-money">{c.render?.(row)}</dd>
            </div>
          ))}
        </dl>
      ),
    },
  };
}

/** One choice behind the gear: its words, then one chip per value (own fields included, so the row may wrap). */
function GearChoice({ label, value, options, onChange }: { label: string; value: string; options: GroupField[]; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <div className="page-view__choice">
      <span className="page-view__label" id={id}>
        {label}
      </span>
      <div className="forecast-chips" role="group" aria-labelledby={id}>
        {options.map((o) => (
          <button key={o.key} type="button" className="btn btn--ghost btn--sm forecast-chip" aria-pressed={o.key === value} onClick={() => onChange(o.key)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The customer of each open deal, by deal: `deals_list` answers one pipeline a call, the names stand in the contacts. */
function customersOf(boards: readonly unknown[], contacts: unknown): Map<string, string> {
  const list = (body: unknown, key: string): Record<string, unknown>[] => {
    const rows = (body as Record<string, unknown> | null)?.[key];
    return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  };
  const names = new Map(list(contacts, 'contacts').map((c) => [c.id, c.name]));
  const out = new Map<string, string>();
  for (const board of boards) {
    for (const deal of list(board, 'deals')) {
      const name = names.get(deal.contactId);
      if (typeof deal.id === 'string' && typeof name === 'string') out.set(deal.id, name);
    }
  }
  return out;
}

export function Forecast({ head }: { head?: (parts: ForecastHead) => ReactNode } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const calendar = useCalendarFormat();

  const [groupBy, setGroupBy] = useState('stage');
  const [horizon, setHorizon] = useState<number>(6);
  const [period, setPeriod] = useState(previousMonth());

  const [pipeline, setPipeline] = useState<PipelineModel | null>(null);
  const [kpis, setKpis] = useState<KpiModel | null>(null);
  const [revenue, setRevenue] = useState<RevenueModel | null>(null);
  const [vsActual, setVsActual] = useState<VsActualModel | null>(null);
  const [conversion, setConversion] = useState<ConversionModel | null>(null);
  const [groupFields, setGroupFields] = useState<GroupField[]>([]);
  // D235 W5 (US-C03.9): the date a deal is placed by, the board view (person pref forecast.view), the drag.
  const [dateField, setDateField] = useState('expected_close');
  const [dateFields, setDateFields] = useState<GroupField[]>([]);
  const [viewPref, setViewPref] = usePref<string>('forecast.view');
  const [dragDeal, setDragDeal] = useState<string | null>(null);
  const [customers, setCustomers] = useState<ReadonlyMap<string, string>>(new Map());
  const { can } = useCapabilities();
  const phone = usePhone();
  // The months name deals, so they need deals.read.
  const board = viewPref === 'board' && can(CAP.dealsRead);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [readError, setReadError] = useState<Err | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    setReadError(null);
    const [pipelineRes, kpiRes, revenueRes, vsRes, fieldsRes, conversionRes] = await Promise.all([
      client.call('forecast_weighted_pipeline', { workspaceId, groupBy }),
      client.call('forecast_sales_kpis', { workspaceId, from: isoDaysAgo(365), to: isoDaysAgo(0), groupBy: 'lost_reason' }),
      client.call('forecast_revenue', { workspaceId, horizonMonths: horizon, ...(dateField === 'expected_close' ? {} : { dateField }) }),
      client.call('forecast_vs_actual', { workspaceId, period }),
      client.call('list_field_defs', { workspaceId, entityKind: 'deal' }),
      client.call('forecast_stage_conversion', { workspaceId, from: isoDaysAgo(365), to: isoDaysAgo(0) }),
    ]);
    const responses = [pipelineRes, kpiRes, revenueRes, vsRes];
    if (responses.some((r) => isErr(r.body) && ((r.body as Err).error === 'permission_denied' || r.status === 403))) {
      setDenied(true);
      setLoading(false);
      return;
    }
    // A NAMED rejection of one read (invalid_period from the period picker, a stale groupBy after a
    // field was archived) keeps the rest of the surface alive and offers the way out inline.
    const named = responses.find((r) => isErr(r.body));
    if (named !== undefined) setReadError(named.body as Err);

    const parsedPipeline = isErr(pipelineRes.body) ? null : parsePipeline(pipelineRes.body);
    const parsedRevenue = isErr(revenueRes.body) ? null : parseRevenue(revenueRes.body);
    if (parsedPipeline === null && named === undefined) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setPipeline(parsedPipeline);
    setRevenue(parsedRevenue);
    setKpis(isErr(kpiRes.body) ? null : (kpiRes.body as unknown as KpiModel));
    setVsActual(isErr(vsRes.body) ? null : (vsRes.body as unknown as VsActualModel));
    if (!isErr(fieldsRes.body)) {
      setGroupFields(parseGroupFields(fieldsRes.body));
      setDateFields(parseDateFields(fieldsRes.body));
    }
    // A side read: a refused or older engine leaves the conversion panel out, the rest intact.
    const conv = conversionRes.body as unknown as ConversionModel | null;
    setConversion(!isErr(conversionRes.body) && conv !== null && Array.isArray(conv.stages) ? conv : null);
    setLoading(false);
  }, [client, workspaceId, groupBy, horizon, period, dateField]);

  /** D235 W5 (US-C03.9, fc-board): a card dropped on a month re-dates the deal's expected close (deals.write). */
  const moveToMonth = useCallback(
    async (dealId: string, month: string) => {
      if (workspaceId === null || revenue === null) return;
      const deal = revenue.openDeals.find((d) => d.dealId === dealId);
      if (deal === undefined || deal.periodKey === month) return;
      const res = await client.call('deals_update', {
        workspaceId,
        dealId,
        patch: { expectedCloseOn: redate(month, deal.expectedCloseOn) },
        idempotencyKey: crypto.randomUUID(),
      });
      if (isErr(res.body)) setReadError(res.body);
      else void load();
    },
    [client, workspaceId, revenue, load],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // The customer under a deal's title in the months, so two deals of one name stay apart. A side read: refused, the cards
  // carry the title alone.
  useEffect(() => {
    if (workspaceId === null || !board) return undefined;
    let gone = false;
    void (async () => {
      const [first, contacts] = await Promise.all([client.call('deals_list', { workspaceId }), client.call('list_contacts', { workspaceId })]);
      if (gone || isErr(first.body) || isErr(contacts.body)) return;
      const b = first.body as { pipelines?: { id?: unknown }[]; pipeline?: { id?: unknown } | null };
      const others = (Array.isArray(b.pipelines) ? b.pipelines : []).map((x) => x.id).filter((id): id is string => typeof id === 'string' && id !== b.pipeline?.id);
      const rest = await Promise.all(others.map((pipelineId) => client.call('deals_list', { workspaceId, pipelineId })));
      if (!gone) setCustomers(customersOf([first.body, ...rest.map((x) => x.body)], contacts.body));
    })();
    return () => {
      gone = true;
    };
  }, [client, workspaceId, board]);

  const dealsByMonth = useMemo(() => {
    const out = new Map<string, RevenueModel['openDeals']>();
    for (const d of revenue?.openDeals ?? []) out.set(d.periodKey, [...(out.get(d.periodKey) ?? []), d]);
    return out;
  }, [revenue]);

  // The named-read recovery: return every filter (group-by, horizon, period) to its default. This is
  // a RESET, not a retry of the same rejected input, so it carries the `reset` label, not the generic
  // "try again". Changing the filters re-runs `load` through its dependency on them.
  const resetFilters = useCallback(() => {
    setGroupBy('stage');
    setHorizon(6);
    setPeriod(previousMonth());
    setDateField('expected_close');
  }, []);

  if (workspaceId === null) return <NoWorkspaceState />;

  const currency = pipeline?.baseCurrency ?? 'CHF';
  const quoteOnlyFunnel =
    (revenue?.totalOpenQuotesMinor ?? 0) > 0 || (revenue?.totalOrdersUninvoicedMinor ?? 0) > 0 || (revenue?.excluded.length ?? 0) > 0;
  const isEmpty = pipeline !== null && pipeline.totalDealCount === 0 && !quoteOnlyFunnel;

  const bucketLabel = (row: PipelineRow): string => {
    if (row.key !== 'none') return row.label;
    return groupBy === 'month' || groupBy === 'quarter' ? t('forecast.bucket.no_date') : t('forecast.bucket.none');
  };

  const delta = vsActual?.deltaMinor ?? 0;
  const deltaLabel = delta > 0 ? t('forecast.vsActual.over') : delta < 0 ? t('forecast.vsActual.under') : t('forecast.vsActual.even');

  /** What the total leaves out, counted per kind ("2 Offerten, 1 Auftrag"): the engine names ids only, never a word. */
  const excludedCounts = (entries: RevenueModel['excluded']): string => {
    const orders = entries.filter((e) => e.salesOrderId !== undefined).length;
    const quotes = entries.length - orders;
    const part = (n: number, kind: 'quotes' | 'orders') => (n === 0 ? [] : [t(`forecast.excluded.${kind}.${n === 1 ? 'one' : 'other'}`, { n })]);
    return [...part(quotes, 'quotes'), ...part(orders, 'orders')].join(', ');
  };

  // The pipeline and revenue breakdowns are the shared DataTable (frame overflow, sticky header,
  // density, tabular figures). The totals row rides DataTable's tfoot via `footer`. The weighted
  // total keeps the accent ink through a wrapping span, since DataTable's tfoot is neutral by default.
  // The currency stands once, in the head or at the total. A phone holds two columns: the others open below their row.
  const pipelineColumns: DataTableColumn<PipelineRow>[] = [
    { key: 'group', header: t('forecast.pipelineTable.col.group'), render: (row) => bucketLabel(row) },
    { key: 'count', header: t('forecast.pipelineTable.col.count'), numeric: true, render: (row) => row.dealCount },
    { key: 'value', header: t('forecast.pipelineTable.col.value'), numeric: true, render: (row) => amountOnly(row.valueBaseMinor) },
    { key: 'weighted', header: t('forecast.pipelineTable.col.weighted'), numeric: true, render: (row) => amountOnly(row.weightedMinor) },
  ];
  const pipelineFooter: DataTableFooterCell[] =
    pipeline === null
      ? []
      : [
          { key: 'group', content: t('forecast.pipelineTable.total') },
          { key: 'count', content: pipeline.totalDealCount },
          { key: 'value', content: amountOnly(pipeline.totalValueBaseMinor) },
          { key: 'weighted', content: <span className="forecast-total">{amountOnly(pipeline.totalWeightedMinor)}</span> },
        ];

  const revenueColumns: DataTableColumn<RevenueRow>[] = [
    { key: 'period', header: t('forecast.revenue.col.period'), render: (row) => calendar.month(row.periodKey) },
    { key: 'weighted', header: t('forecast.revenue.col.weighted'), numeric: true, render: (row) => amountOnly(row.weightedOpenMinor) },
    { key: 'wonUninvoiced', header: t('forecast.revenue.col.wonUninvoiced'), numeric: true, render: (row) => amountOnly(row.wonUninvoicedMinor) },
    { key: 'openQuotes', header: t('forecast.revenue.col.openQuotes'), numeric: true, render: (row) => amountOnly(row.openQuotesMinor) },
    { key: 'orders', header: t('forecast.revenue.col.orders'), numeric: true, render: (row) => amountOnly(row.ordersUninvoicedMinor ?? 0) },
    { key: 'total', header: `${t('forecast.revenue.col.total')} (${revenue?.baseCurrency ?? currency})`, numeric: true, render: (row) => <span className="forecast-total">{amountOnly(row.totalMinor)}</span> },
  ];

  // The switches need no read, so they stand at once; without the right there is nothing to switch.
  const parts: ForecastHead = {
    aside:
      board && !denied && revenue !== null ? (
        <span className="forecast-sum">
          {t('forecast.weighted')} <b className="t-money">{formatMoney(revenue.rows.reduce((sum, row) => sum + row.weightedOpenMinor, 0), revenue.baseCurrency)}</b>
        </span>
      ) : undefined,
    controls: denied ? null : (
      <>
        <Segmented
          value={String(horizon)}
          onChange={(val) => setHorizon(Number.parseInt(val, 10))}
          options={HORIZONS.map((months) => ({ value: String(months), label: t('forecast.horizon.months', { count: months }) }))}
          label={t('forecast.horizon.label')}
        />
        {/* D235 W5 (US-C03.9, fc-board): the person pref forecast.view; the months name deals, so they need deals.read. */}
        {can(CAP.dealsRead) && (
          <Segmented
            value={board ? 'board' : 'table'}
            onChange={(val) => void setViewPref(val === 'board' ? 'board' : 'table')}
            options={[
              { value: 'table', label: t('forecast.w5.viewTable') },
              { value: 'board', label: t('forecast.w5.viewBoard') },
            ]}
            label={t('forecast.w5.view')}
          />
        )}
      </>
    ),
    gear: denied ? null : (
      <PageViewMenu
        keys={[]}
        reset={false}
        allHref="/my-settings?area=forecast"
        lead={
          <>
            {/* The grouping and the compared month shape the tables only, so they are offered beside them only. */}
            {!board && (
              <GearChoice
                label={t('forecast.group.label')}
                value={groupBy}
                onChange={setGroupBy}
                options={[...['stage', 'month', 'quarter'].map((key) => ({ key, label: t(`forecast.group.${key}`) })), ...groupFields]}
              />
            )}
            {/* D235 W5 (US-C03.9, fc-date-field): which day places a deal. */}
            <GearChoice
              label={t('forecast.w5.dateField')}
              value={dateField}
              onChange={setDateField}
              options={[{ key: 'expected_close', label: t('forecast.w5.expectedClose') }, { key: 'closed_at', label: t('forecast.w5.closedAt') }, ...dateFields]}
            />
            {!board && (
              <div className="page-view__choice">
                <span className="page-view__label">{t('forecast.period.label')}</span>
                <MonthField ariaLabel={t('forecast.period.label')} value={period} onChange={setPeriod} />
              </div>
            )}
          </>
        }
      />
    ),
  };
  const pageHead =
    head === undefined ? (
      <SurfaceHeader title={t('forecast.route.title')} titleId="forecast-title" help={<SurfaceHelp surface="Forecast" />} titleAside={parts.aside} actions={parts.gear} toolbar={parts.controls} />
    ) : (
      head(parts)
    );
  if (denied) {
    return (
      <>
        {pageHead}
        <PermissionDenied body={t('forecast.denied')} />
      </>
    );
  }

  return (
    <section className="forecast" aria-label={t('forecast.route.title')}>
      {pageHead}
      {loading && <Skeleton rows={6} labelKey="forecast.loading" />}
      {!loading && failed && <ErrorBanner onRetry={() => void load()} context="read" />}
      {!loading && !failed && readError !== null && (
        <div className="forecast-read-error">
          <ErrorBanner
            error={readError}
            context="read"
            message={
              ['invalid_horizon', 'invalid_range', 'invalid_group_by', 'invalid_period', 'not_found'].includes(readError.error)
                ? refusalText(t, readError, { own: 'forecast.error' })
                : undefined
            }
          />
          {/* The way out the spec names: reset the filter, not "try again" on the same bad input. */}
          <button type="button" className="btn btn--secondary forecast-reset" onClick={resetFilters}>
            {t('forecast.error.reset')}
          </button>
        </div>
      )}

      {!loading && !failed && isEmpty && (
        <EmptyState
          title={t('forecast.empty')}
          hint={t('forecast.emptyHint')}
          action={{ label: t('forecast.emptyCta'), to: '/deals' }}
        />
      )}

      {!loading && !failed && !isEmpty && board && revenue !== null && (
        <div className="forecast-board">
          {revenue.rows.map((row, index) => {
            const droppable = dragDeal !== null && dateField === 'expected_close' && can(CAP.dealsWrite);
            const deals = dealsByMonth.get(row.periodKey) ?? [];
            const month = calendar.month(row.periodKey);
            return (
              <section
                key={row.periodKey}
                className="forecast-board-col panel"
                aria-label={month}
                onDragOver={(e) => {
                  if (droppable) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = e.dataTransfer.getData('text/plain') || dragDeal;
                  setDragDeal(null);
                  if (id && droppable) void moveToMonth(id, row.periodKey);
                }}
              >
                <header className="forecast-board-head">
                  {/* The year stands where it begins: at the first month and at each January. */}
                  <h2>{index === 0 || row.periodKey.endsWith('-01') ? month : month.replace(/ \d{4}$/, '')}</h2>
                  {deals.length > 0 && (
                    <span className="t-num" title={t('forecast.pipelineTable.col.count')}>
                      {deals.length}
                    </span>
                  )}
                  <b className="t-money">{formatMoney(row.weightedOpenMinor, revenue.baseCurrency)}</b>
                </header>
                {deals.length > 0 && (
                  <ul>
                    {deals.map((d) => (
                      <li
                        key={d.dealId}
                        className="forecast-board-card"
                        draggable={dateField === 'expected_close' && can(CAP.dealsWrite)}
                        onDragStart={(e) => {
                          e.dataTransfer.setData('text/plain', d.dealId);
                          setDragDeal(d.dealId);
                        }}
                        onDragEnd={() => setDragDeal(null)}
                      >
                        <span className="forecast-board-title" title={d.title}>
                          {d.title}
                        </span>
                        <span className="forecast-board-customer" title={customers.get(d.dealId)}>
                          {customers.get(d.dealId) ?? ''}
                        </span>
                        <span className="t-money">{amountOnly(d.weightedMinor)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}

      {!loading && !failed && !isEmpty && !board && (
        <>
          {/* (2) the KPI strip: agent-first numbers, human-visible (US-C03.2). */}
          <SizedBoxes
            page="forecast"
            boxes={KPI_BOXES}
            min={176}
            // A large amount stands on one line: CHF 1'128'450.00.
            quarter={224}
            cap={KPI_BOXES.length}
            gap={32}
            as="section"
            className="forecast-kpis panel"
            aria-label={t('forecast.kpi.title')}
          >
            <SizedBox id="conversion" name={t('forecast.kpi.conversion')} className="forecast-kpi">
              {(corner) => (
                <>
                  <span className="forecast-kpi-label">{t('forecast.kpi.conversion')}</span>
                  <span className="forecast-kpi-value t-num">
                    {kpis?.conversionRateBp == null ? '–' : `${(kpis.conversionRateBp / 100).toFixed(1)} %`}
                  </span>
                  {kpis !== null && kpis.sample === 0 && <span className="forecast-kpi-hint">{t('forecast.kpi.no_sample')}</span>}
                  {corner}
                </>
              )}
            </SizedBox>
            <SizedBox id="avg_deal" name={t('forecast.kpi.avg_deal')} className="forecast-kpi">
              {(corner) => (
                <>
                  <span className="forecast-kpi-label">{t('forecast.kpi.avg_deal')}</span>
                  <span className="forecast-kpi-value t-money">
                    {kpis?.avgDealSizeMinor == null ? '–' : formatMoney(kpis.avgDealSizeMinor, kpis.baseCurrency)}
                  </span>
                  {kpis !== null && kpis.sample === 0 && <span className="forecast-kpi-hint">{t('forecast.kpi.no_sample')}</span>}
                  {corner}
                </>
              )}
            </SizedBox>
            <SizedBox id="cycle" name={t('forecast.kpi.cycle')} className="forecast-kpi">
              {(corner) => (
                <>
                  <span className="forecast-kpi-label">{t('forecast.kpi.cycle')}</span>
                  <span className="forecast-kpi-value t-num">{kpis?.avgCycleDays == null ? '–' : kpis.avgCycleDays}</span>
                  {/* At an empty sample the dash is honest only if it SAYS so, the way the other two KPIs
                      do; otherwise the reader sees the trailing-12-months window under a bare dash. */}
                  <span className="forecast-kpi-hint">
                    {kpis !== null && kpis.sample === 0 ? t('forecast.kpi.no_sample') : t('forecast.kpi.window')}
                  </span>
                  {corner}
                </>
              )}
            </SizedBox>
          </SizedBoxes>

          {/* (1) the weighted-pipeline table with the Gruppierung switch (US-C03.1). */}
          {pipeline !== null && pipeline.rows.length > 0 && (
            <section className="panel forecast-panel" aria-label={t('forecast.pipelineTable.title')}>
              <h2>{t('forecast.pipelineTable.title')}</h2>
              <DataTable
                {...forPhone(phone, pipelineColumns, ['group', 'weighted'], bucketLabel)}
                rows={pipeline.rows}
                rowKey={(row) => row.key}
                footer={pipelineFooter.filter((cell) => !phone || cell.key === 'group' || cell.key === 'weighted')}
              />
            </section>
          )}

          {/* (3) the horizon forecast: three labelled components per month (US-C03.3). */}
          {revenue !== null && (
            <section className="panel forecast-panel" aria-label={t('forecast.revenue.title')}>
              <h2>{t('forecast.revenue.title')}</h2>
              <DataTable {...forPhone(phone, revenueColumns, ['period', 'total'], (row) => calendar.month(row.periodKey))} rows={revenue.rows} rowKey={(row) => row.periodKey} />
              {revenue.excluded.length > 0 && (
                <ul className="forecast-excluded" aria-label={t('forecast.excluded.fx')}>
                  <li>
                    <Status kind="warn" label={t('forecast.excluded.fx')} />{' '}
                    <span>({excludedCounts(revenue.excluded)})</span>
                  </li>
                </ul>
              )}
            </section>
          )}

          {/* D235 W3 (US-C03.10): where deals drop out, per stage, and the pipeline-to-close rate. */}
          {conversion !== null && conversion.stages.length > 0 && (
            <section className="panel forecast-panel" aria-label={t('forecast.conversion.title')}>
              <h2>{t('forecast.conversion.title')}</h2>
              <DataTable
                columns={[
                  { key: 'stage', header: t('forecast.conversion.col.stage'), render: (row) => row.name },
                  { key: 'sample', header: t('forecast.conversion.col.sample'), numeric: true, render: (row) => row.sample },
                  { key: 'rate', header: t('forecast.conversion.col.rate'), numeric: true, render: (row) => bp(row.forwardRateBp) },
                ]}
                rows={conversion.stages}
                rowKey={(row) => row.stageId}
                footer={[
                  { key: 'stage', content: t('forecast.conversion.toClose') },
                  { key: 'sample', content: conversion.createdCount },
                  { key: 'rate', content: bp(conversion.pipelineToCloseBp) },
                ]}
              />
            </section>
          )}

          {/* D235 W3 (US-C03.10, lost-report): lost deals by reason. */}
          {kpis?.lostReasons !== undefined && kpis.lostReasons.length > 0 && (
            <section className="panel forecast-panel" aria-label={t('forecast.lost.title')}>
              <h2>{t('forecast.lost.title')}</h2>
              <LostReasons rows={kpis.lostReasons} currency={kpis.baseCurrency} />
            </section>
          )}

          {/* (4) the vs-actual reconciliation: the signed figure AND its direction word, never colour
              alone (US-C03.4). */}
          {vsActual !== null && (
            <section className="panel forecast-panel" aria-label={t('forecast.vsActual.title')}>
              <h2>{t('forecast.vsActual.title')}</h2>
              <dl className="forecast-vs">
                <div>
                  <dt>{t('forecast.vsActual.actual')}</dt>
                  <dd className="t-money">{formatMoney(vsActual.actualRevenueMinor, vsActual.baseCurrency)}</dd>
                </div>
                <div>
                  <dt>{t('forecast.vsActual.pipeline')}</dt>
                  <dd className="t-money">{formatMoney(vsActual.wonInPeriodMinor, vsActual.baseCurrency)}</dd>
                </div>
                <div>
                  <dt>{t('forecast.vsActual.delta')}</dt>
                  <dd>
                    <span className="t-money">{formatMoney(vsActual.deltaMinor, vsActual.baseCurrency)}</span>{' '}
                    <span className="forecast-delta-label">{deltaLabel}</span>
                  </dd>
                </div>
                <div>
                  <dt>{t('forecast.vsActual.wonNotInvoiced')}</dt>
                  <dd className="t-money">{formatMoney(vsActual.wonNotInvoicedMinor, vsActual.baseCurrency)}</dd>
                </div>
                <div>
                  <dt>{t('forecast.vsActual.invoicedWithoutDeal')}</dt>
                  <dd className="t-money">{formatMoney(vsActual.invoicedWithoutDealMinor, vsActual.baseCurrency)}</dd>
                </div>
              </dl>
            </section>
          )}
        </>
      )}
    </section>
  );
}

export default Forecast;
