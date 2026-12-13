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
 * conversion rate is a claim, and one the engine did not make). The disclaimer "Prognose, keine
 * Buchhaltungszahl." is ALWAYS rendered: only the vs-actual Ist column is posted A08 revenue.
 * FX-excluded quotes render as a warn-Status list, so a degraded total says what it excludes.
 *
 * Round 2 (D137): the four-step horizon is a Segmented control (K-11; Gruppierung stays a Select,
 * it grows with the custom fields); the exclusions are Status words and the delta loses its
 * triangle dingbat, its word carries the direction (K-22); a failed read says so (K-35); months
 * read as words (K-38); every figure outside a DataTable is `.t-money` (tabular, never wrapped).
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE AND NOT THE ENFORCEMENT (the standing Studio rule):
 * the engine gates every forecast verb on `read_books`, and a denial renders the shared padlock
 * panel, never an empty forecast that looks like "no deals exist".
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Field } from '../../components/Field';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Select } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { Status } from '../../components/Status';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { usePref } from '../../lib/prefs';
import { CAP, useCapabilities } from '../../lib/capabilities';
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

const HORIZONS = [3, 6, 12, 24] as const;

export function Forecast() {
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
  const { can } = useCapabilities();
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

  // The named-read recovery: return every filter (group-by, horizon, period) to its default. This is
  // a RESET, not a retry of the same rejected input, so it carries the `reset` label, not the generic
  // "try again". Changing the filters re-runs `load` through its dependency on them.
  const resetFilters = useCallback(() => {
    setGroupBy('stage');
    setHorizon(6);
    setPeriod(previousMonth());
  }, []);

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('forecast.denied')} />;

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

  // The pipeline and revenue breakdowns are the shared DataTable (frame overflow, sticky header,
  // density, tabular figures). The totals row rides DataTable's tfoot via `footer`. The weighted
  // total keeps the accent ink through a wrapping span, since DataTable's tfoot is neutral by default.
  const pipelineColumns: DataTableColumn<PipelineRow>[] = [
    { key: 'group', header: t('forecast.pipelineTable.col.group'), render: (row) => bucketLabel(row) },
    { key: 'count', header: t('forecast.pipelineTable.col.count'), numeric: true, render: (row) => row.dealCount },
    { key: 'value', header: t('forecast.pipelineTable.col.value'), numeric: true, render: (row) => formatMoney(row.valueBaseMinor, currency) },
    { key: 'weighted', header: t('forecast.pipelineTable.col.weighted'), numeric: true, render: (row) => formatMoney(row.weightedMinor, currency) },
  ];
  const pipelineFooter: DataTableFooterCell[] =
    pipeline === null
      ? []
      : [
          { key: 'group', content: t('forecast.pipelineTable.total') },
          { key: 'count', content: pipeline.totalDealCount },
          { key: 'value', content: formatMoney(pipeline.totalValueBaseMinor, currency) },
          { key: 'weighted', content: <span className="forecast-total">{formatMoney(pipeline.totalWeightedMinor, currency)}</span> },
        ];

  const revenueColumns: DataTableColumn<RevenueRow>[] = [
    { key: 'period', header: t('forecast.revenue.col.period'), render: (row) => calendar.month(row.periodKey) },
    { key: 'weighted', header: t('forecast.revenue.col.weighted'), numeric: true, render: (row) => formatMoney(row.weightedOpenMinor, revenue?.baseCurrency ?? currency) },
    { key: 'wonUninvoiced', header: t('forecast.revenue.col.wonUninvoiced'), numeric: true, render: (row) => formatMoney(row.wonUninvoicedMinor, revenue?.baseCurrency ?? currency) },
    { key: 'openQuotes', header: t('forecast.revenue.col.openQuotes'), numeric: true, render: (row) => formatMoney(row.openQuotesMinor, revenue?.baseCurrency ?? currency) },
    { key: 'orders', header: t('forecast.revenue.col.orders'), numeric: true, render: (row) => formatMoney(row.ordersUninvoicedMinor ?? 0, revenue?.baseCurrency ?? currency) },
    { key: 'total', header: t('forecast.revenue.col.total'), numeric: true, render: (row) => <span className="forecast-total">{formatMoney(row.totalMinor, revenue?.baseCurrency ?? currency)}</span> },
  ];

  return (
    <section className="forecast" aria-labelledby="forecast-title">
      <SurfaceHeader
        title={t('forecast.route.title')}
        titleId="forecast-title"
        help={<SurfaceHelp surface="Forecast" />}
        /* The §3 boundary, always on screen: only the Ist column below is an accounting figure. */
        subtitle={t('forecast.disclaimer')}
        /* D187 (Berichte A): the grouping, horizon and period sit in the sticky header's second row. */
        toolbar={
          <>
            <Field label={t('forecast.group.label')} className="forecast-field">
              <Select
                value={groupBy}
                onChange={(val) => setGroupBy(val)}
                options={[
                  { value: 'stage', label: t('forecast.group.stage') },
                  { value: 'month', label: t('forecast.group.month') },
                  { value: 'quarter', label: t('forecast.group.quarter') },
                ]}
                groups={
                  groupFields.length > 0
                    ? [
                        {
                          label: t('forecast.group.custom'),
                          options: groupFields.map((f) => ({ value: f.key, label: f.label })),
                        },
                      ]
                    : undefined
                }
                ariaLabel={t('forecast.group.label')}
              />
            </Field>
            <div className="forecast-field">
              <span id="forecast-horizon-label">{t('forecast.horizon.label')}</span>
              <Segmented
                value={String(horizon)}
                onChange={(val) => setHorizon(Number.parseInt(val, 10))}
                options={HORIZONS.map((months) => ({
                  value: String(months),
                  label: t('forecast.horizon.months', { count: months }),
                }))}
                labelledBy="forecast-horizon-label"
              />
            </div>
            {/* D235 W5 (US-C03.9, fc-date-field): which day places a deal. */}
            <Field label={t('forecast.w5.dateField')} className="forecast-field">
              <Select
                value={dateField}
                onChange={setDateField}
                options={[
                  { value: 'expected_close', label: t('forecast.w5.expectedClose') },
                  { value: 'closed_at', label: t('forecast.w5.closedAt') },
                  ...dateFields.map((f) => ({ value: f.key, label: f.label })),
                ]}
                ariaLabel={t('forecast.w5.dateField')}
              />
            </Field>
            {/* D235 W5 (US-C03.9, fc-board): the person pref forecast.view; the board names deals, so it needs deals.read. */}
            {can(CAP.dealsRead) && (
            <div className="forecast-field">
              <span id="forecast-view-label">{t('forecast.w5.view')}</span>
              <Segmented
                value={viewPref === 'board' ? 'board' : 'table'}
                onChange={(val) => void setViewPref(val === 'board' ? 'board' : 'table')}
                options={[
                  { value: 'table', label: t('forecast.w5.viewTable') },
                  { value: 'board', label: t('forecast.w5.viewBoard') },
                ]}
                labelledBy="forecast-view-label"
              />
            </div>
            )}
            <Field label={t('forecast.period.label')} className="forecast-field">
              <input className="field" type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
            </Field>
          </>
        }
      />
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

      {!loading && !failed && !isEmpty && (
        <>
          {/* (2) the KPI strip: agent-first numbers, human-visible (US-C03.2). */}
          <section className="forecast-kpis panel" aria-label={t('forecast.kpi.title')}>
            <div className="forecast-kpi">
              <span className="forecast-kpi-label">{t('forecast.kpi.conversion')}</span>
              <span className="forecast-kpi-value t-num">
                {kpis?.conversionRateBp == null ? '–' : `${(kpis.conversionRateBp / 100).toFixed(1)} %`}
              </span>
              {kpis !== null && kpis.sample === 0 && <span className="forecast-kpi-hint">{t('forecast.kpi.no_sample')}</span>}
            </div>
            <div className="forecast-kpi">
              <span className="forecast-kpi-label">{t('forecast.kpi.avg_deal')}</span>
              <span className="forecast-kpi-value t-money">
                {kpis?.avgDealSizeMinor == null ? '–' : formatMoney(kpis.avgDealSizeMinor, kpis.baseCurrency)}
              </span>
              {kpis !== null && kpis.sample === 0 && <span className="forecast-kpi-hint">{t('forecast.kpi.no_sample')}</span>}
            </div>
            <div className="forecast-kpi">
              <span className="forecast-kpi-label">{t('forecast.kpi.cycle')}</span>
              <span className="forecast-kpi-value t-num">{kpis?.avgCycleDays == null ? '–' : kpis.avgCycleDays}</span>
              {/* At an empty sample the dash is honest only if it SAYS so, the way the other two KPIs
                  do; otherwise the reader sees the trailing-12-months window under a bare dash. */}
              <span className="forecast-kpi-hint">
                {kpis !== null && kpis.sample === 0 ? t('forecast.kpi.no_sample') : t('forecast.kpi.window')}
              </span>
            </div>
          </section>

          {/* (1) the weighted-pipeline table with the Gruppierung switch (US-C03.1). */}
          {pipeline !== null && pipeline.rows.length > 0 && (
            <section className="panel forecast-panel" aria-label={t('forecast.pipelineTable.title')}>
              <h2>{t('forecast.pipelineTable.title')}</h2>
              <DataTable
                columns={pipelineColumns}
                rows={pipeline.rows}
                rowKey={(row) => row.key}
                footer={pipelineFooter}
              />
            </section>
          )}

          {/* (3) the horizon forecast: three labelled components per month (US-C03.3). */}
          {revenue !== null && (
            <section className="panel forecast-panel" aria-label={t('forecast.revenue.title')}>
              <h2>{t('forecast.revenue.title')}</h2>
              {viewPref === 'board' && can(CAP.dealsRead) ? (
                <div className="forecast-board">
                  {revenue.rows.map((row) => {
                    const droppable = dragDeal !== null && dateField === 'expected_close' && can(CAP.dealsWrite);
                    return (
                      <section
                        key={row.periodKey}
                        className="forecast-board-col"
                        aria-label={row.periodKey}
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
                        <h3 className="t-num">{row.periodKey}</h3>
                        <ul>
                          {revenue.openDeals
                            .filter((d) => d.periodKey === row.periodKey)
                            .map((d) => (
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
                                <span>{d.title}</span> <span className="t-money">{formatMoney(d.weightedMinor, revenue.baseCurrency)}</span>
                              </li>
                            ))}
                        </ul>
                      </section>
                    );
                  })}
                </div>
              ) : (
                <DataTable columns={revenueColumns} rows={revenue.rows} rowKey={(row) => row.periodKey} />
              )}
              {revenue.excluded.length > 0 && (
                <ul className="forecast-excluded" aria-label={t('forecast.excluded.fx')}>
                  {revenue.excluded.map((entry) => (
                    <li key={entry.quoteId ?? entry.salesOrderId}>
                      <Status kind="warn" label={t('forecast.excluded.fx')} /> <span>({entry.quoteId ?? entry.salesOrderId})</span>
                    </li>
                  ))}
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
              <DataTable
                columns={[
                  { key: 'reason', header: t('forecast.lost.col.reason'), render: (row) => row.reason },
                  { key: 'count', header: t('forecast.lost.col.count'), numeric: true, render: (row) => row.count },
                  { key: 'value', header: t('forecast.lost.col.value'), numeric: true, render: (row) => formatMoney(row.valueBaseMinor, kpis.baseCurrency) },
                ]}
                rows={kpis.lostReasons}
                rowKey={(row) => row.reason}
              />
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
