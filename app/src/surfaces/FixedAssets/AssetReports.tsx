/**
 * H09, Fixed Assets -> Reports (`/asset-reports`): the READ-ONLY reporting lens over the whole
 * fixed-asset cluster (H00-H08). One surface, a tab per standard report:
 *
 *   Register (US-H09.1)      the filterable register + totals footer
 *   Forecast (US-H09.2)      a multi-period depreciation projection
 *   Disposals (US-H09.4)     the gain/loss pack for a date range
 *   Acquisitions (US-H09.5)  what was capitalised in a range
 *   NBV by dimension (US-H09.7)
 *   End of life (US-H09.8)   assets fully depreciated or approaching residual
 *
 * Each tab drives one pure MCP read verb and renders the shared DataTable with a totals footer (D118
 * B2). Every figure renders VERBATIM from the read verb; nothing is recomputed here. This surface
 * POSTS NOTHING; `whoami` is not consulted (the engine is the real gate, the standing Studio rule) and
 * the reports fail open to an error banner with retry. The tab strip is the shared Tabs primitive; a
 * panel loads its report ONLY while selected (its component mounts when the tab activates), so the six
 * reads are not fired at once. Reconciliation and per-asset history are their own H07 surfaces.
 *
 * D241 (area 11 Anlagen, the owner's picks of 24.11.2026) adds the Anlagespiegel tab, four optional tabs
 * that appear only while their setting is on (Sofortabschreibungen, ESTV-Maximum, Anhang, Versicherung;
 * each off by default), an Import tab for the register of a previous program (a dry run first, then one
 * "Übernehmen"), and two download icons on every report (CSV, PDF) that hand over the engine's own
 * `asset_report_export` artifact, so the file carries the figures on screen.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { ReactElement, ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, UNREADABLE_ANSWER, type Err } from '../../lib/client';
import { useLandingTab } from '../../lib/page-access';
import { useIdempotencyKey } from '../../lib/idempotency';
import { FileDrop } from '../../components/FileDrop';
import { AccountCombobox } from '../../components/AccountCombobox';
import { Select } from '../../components/Select';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useI18n, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { Status } from '../../components/Status';
import { assetStatusKind } from './AssetRegister';
import { EmptyState, ErrorBanner, NoWorkspaceState, isRightRefusal } from '../../components/states';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { DateField } from '../../components/DateField';
import { MonthField } from '../../components/MonthField';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { TableGear, useAllRows, useTableList, type TableColumn, type TableLoads } from '../../components/TableList';
import { Chf, chfValue } from './Chf';
import { Tabs } from '../../components/Tabs';
import { PageExplain } from '../../components/PageExplain';
import './FixedAssets.css';
import { bookThisMonth, bookThisYear } from '../../lib/bookDay';

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
// K-71: format through the shared `formatMoney` so de-CH thousands grouping is applied once, in one
// place. These asset reports are kept in the workspace base currency and carry no per-row currency,
// so the base (CHF) is passed explicitly rather than assumed inside the formatter.
const money = (rappen: number): string => formatMoney(rappen, 'CHF');
/** A figure whose currency stands once beside its table's title (STOP 3, 44): the house format without the code. */
const figure = (rappen: number): string => formatMoney(rappen, 'CHF').replace(/^CHF /, '');

/** A report row is an untyped read-model record; the column renderers pull fields by name. */
type Row = Record<string, unknown>;
/** An asset's number and name, as a column sorts and filters them. */
const assetText = (r: Row): string => `${str(r.assetNumber ?? r.number)} ${str(r.name)}`;

type GatedTab = 'taxSchedule' | 'taxAllowable' | 'anhang' | 'insurance';
type ReportTab = 'register' | 'forecast' | 'disposals' | 'acquisitions' | 'nbv' | 'endOfLife' | 'schedule' | GatedTab | 'import';
const TABS: ReportTab[] = [
  'register',
  'schedule',
  'forecast',
  'disposals',
  'acquisitions',
  'nbv',
  'endOfLife',
  'taxSchedule',
  'taxAllowable',
  'anhang',
  'insurance',
  'import',
];

/** This month `YYYY-MM`, the forecast selector's default from. */
const thisPeriod = (): string => bookThisMonth();
/** `n` months forward of a `YYYY-MM`. */
function addMonths(period: string, months: number): string {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1 + months, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
const yearStart = (): string => `${bookThisYear()}-01-01`;
const yearEnd = (): string => `${bookThisYear()}-12-31`;

/**
 * K-16: a report's filters apply live, 250ms after the last change (the Journal's rhythm), where each
 * tab used to need a solid "Anwenden" click. The value settles only when its CONTENT changes, so a
 * fresh object with the same fields never re-reads the report.
 */
const FILTER_DEBOUNCE_MS = 250;
function useSettled<T>(value: T): T {
  const key = JSON.stringify(value);
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => {
      setSettled((prev) => (JSON.stringify(prev) === key ? prev : value));
    }, FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
    // Keyed on the serialised content: `value` itself is a fresh object on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return settled;
}

/** A tiny hook: run an MCP read verb with a params builder, exposing { data, loading, failed, reload }. */
function useReport<T>(
  verb: string,
  buildParams: () => Record<string, unknown>,
  parse: (body: unknown) => T | null,
  deps: unknown[],
) {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(null);
    const res = await client.call(verb, { workspaceId, ...buildParams() });
    if (isErr(res.body)) {
      setFailed(res.body);
      setLoading(false);
      return;
    }
    const parsed = parse(res.body);
    if (parsed === null) {
      setFailed(UNREADABLE_ANSWER);
      setLoading(false);
      return;
    }
    setData(parsed);
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, verb, ...deps]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, loading, failed, reload: load, workspaceId };
}

function rowsOf(body: unknown, key: string): Row[] {
  const o = body as Record<string, unknown>;
  const raw = o !== null && typeof o === 'object' ? o[key] : undefined;
  return Array.isArray(raw) ? raw.filter((r): r is Row => r !== null && typeof r === 'object') : [];
}

/** The report keys `asset_report_export` takes (the engine's closed list). */
export type ExportReport =
  | 'register'
  | 'forecast'
  | 'disposals'
  | 'acquisitions'
  | 'nbv'
  | 'end_of_life'
  | 'schedule'
  | 'tax_schedule'
  | 'tax_allowable'
  | 'anhang'
  | 'insurance';

/** Hand an artifact's base64 bytes to the browser as a file. jsdom has no createObjectURL: a no-op there. */
function downloadArtifact(artifact: { base64?: unknown; filename?: unknown; mediaType?: unknown }): void {
  if (typeof URL.createObjectURL !== 'function' || typeof artifact.base64 !== 'string') return;
  const bin = atob(artifact.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: str(artifact.mediaType) || 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = str(artifact.filename) || 'anlagen';
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * an-rep-export: a report's download, one icon whose menu offers CSV and PDF (STOP 3, 46: two identical glyphs side
 * by side read as one act twice). The file is the engine's (`asset_report_export` over the same params the table was
 * read with), never re-rendered here.
 */
export function ExportMenu({ report, params }: { report: ExportReport; params: Record<string, unknown> }) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [failed, setFailed] = useState(false);
  const run = async (format: 'csv' | 'pdf') => {
    if (workspaceId === null) return;
    setFailed(false);
    const res = await client.call('asset_report_export', { workspaceId, report, format, params, locale: locale === 'en' ? 'en' : 'de' });
    if (isErr(res.body)) {
      setFailed(true);
      return;
    }
    const artifact = (res.body as { artifact?: Record<string, unknown> }).artifact;
    if (artifact === undefined) {
      setFailed(true);
      return;
    }
    downloadArtifact(artifact);
  };
  return (
    <span className="fa-export">
      <OverflowMenu
        icon="download"
        label={t('assets.reports.export.label')}
        tooltip={t('assets.reports.export.label')}
        items={[
          { key: 'csv', label: t('assets.reports.export.csv'), onSelect: () => void run('csv') },
          { key: 'pdf', label: t('assets.reports.export.pdf'), onSelect: () => void run('pdf') },
        ]}
      />
      {failed && <span role="alert" className="fa-loss">{t('assets.reports.export.failed')}</span>}
    </span>
  );
}

/** D172: a workspace setting's value, `undefined` until `settings_get` answers (or when it refuses). */
function useSettingValue(key: string): unknown {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [value, setValue] = useState<unknown>(undefined);
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('settings_get', { workspaceId, key }).then((res) => {
      if (!live || isErr(res.body)) return;
      setValue((res.body as { setting?: { value?: unknown } }).setting?.value);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, key]);
  return value;
}

/** Is a boolean report setting on? Off (the default) until `settings_get` says true. */
const useSettingOn = (key: string): boolean => useSettingValue(key) === true;

/** The year field the yearly reports share; the last full year by default is not assumed: this year. */
const thisYear = (): string => String(bookThisYear());

/** The tab's padlock: its report is refused, so there is nothing to filter, export or list. */
const Refused = ({ error }: { error: Err | null }) => <ErrorBanner context="read" error={error ?? undefined} />;

/**
 * The engine's own total cell of a report: a franc figure (`minor`) or words and counts (`content`). A figure leaves «CHF»
 * out where its column's head names it.
 */
interface ReportTotal {
  key: string;
  content?: ReactNode;
  minor?: number;
  tone?: 'fa-gain' | 'fa-loss';
}

/**
 * A report body: the filter row, then the shared list which owns loading, empty, error and the frame. `failed` renders the
 * error banner above the table; the table then shows nothing while data is null. Refused for a missing right, the padlock
 * stands alone. Keeps every report's shape identical.
 *
 * The totals: while every row of the report is shown, the engine's own figures stand under it. Once a column filter hides
 * a row, the list sums the rows shown instead and says so («Total, 1 von 2»).
 */
function ReportBody({
  id,
  caption,
  filters,
  failed,
  onRetry,
  errorMessage,
  loading,
  columns,
  rows,
  rowKey,
  loads = 'all',
  footer,
  emptyTitle,
  emptyHint,
}: {
  id: string;
  caption: string;
  filters: ReactNode;
  failed: Err | null;
  onRetry: () => void;
  errorMessage: string;
  loading: boolean;
  columns: TableColumn<Row>[];
  rows: readonly Row[];
  rowKey: (r: Row) => string;
  loads?: 'all' | TableLoads;
  footer?: ReportTotal[];
  emptyTitle: string;
  emptyHint: string;
}) {
  const list = useTableList<Row>({ id, columns, rows, rowKey, loads });
  if (isRightRefusal(failed)) return <Refused error={failed} />;
  const unitOf = (key: string) => list.columns.find((c) => c.key === key)?.unit;
  const engine: DataTableFooterCell[] | undefined = footer?.map((cell) => {
    const content = cell.minor === undefined ? cell.content : unitOf(cell.key) === 'CHF' ? figure(cell.minor) : money(cell.minor);
    return { key: cell.key, content: cell.tone === undefined ? content : <span className={cell.tone}>{content}</span> };
  });
  return (
    <>
      {filters}
      {failed !== null && <ErrorBanner context="read" error={failed} message={errorMessage} onRetry={onRetry} />}
      <DataTable
        list={list}
        caption={caption}
        loading={loading}
        footer={rows.length > 0 && list.rows.length === list.every.length ? engine : undefined}
        emptyState={<EmptyState title={emptyTitle} hint={emptyHint} />}
      />
    </>
  );
}

// --- Register --------------------------------------------------------------------------------------

function RegisterReport() {
  const t = useT();
  const [q, setQ] = useState('');
  const applied = useSettled(q.trim());
  const client = useClient();
  const workspaceId = useWorkspaceId();
  // The engine's totals are of the whole filtered register, whichever page says them.
  const [totals, setTotals] = useState<Record<string, unknown>>({});
  // Page after page until every row is here, so that a sort and a filter look at the whole register.
  const read = useCallback(
    async ({ cursor }: { offset: number; cursor: string | null }) => {
      const res = await client.call('asset_register_report', {
        workspaceId: workspaceId ?? '',
        filter: applied.length > 0 ? { q: applied } : {},
        limit: 5000,
        ...(cursor === null ? {} : { cursor }),
      });
      if (isErr(res.body)) return res.body;
      const b = res.body as Record<string, unknown>;
      const sums = (b.totals ?? {}) as Record<string, unknown>;
      setTotals(sums);
      return { rows: rowsOf(b, 'rows'), cursor: typeof b.nextCursor === 'string' ? b.nextCursor : null, ...(typeof sums.count === 'number' ? { total: sums.count } : {}) };
    },
    [client, workspaceId, applied],
  );
  const all = useAllRows<Row>(workspaceId === null ? null : read);
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    { key: 'number', name: true, header: t('assets.reports.register.col.number'), value: (r) => str(r.number), render: (r) => <span className="fa-code">{str(r.number)}</span> },
    { key: 'name', name: true, fill: true, header: t('assets.reports.register.col.name'), value: (r) => str(r.name) },
    { key: 'category', header: t('assets.reports.register.col.category'), kind: 'category', value: (r) => str(r.categoryCode) },
    {
      key: 'status',
      header: t('assets.reports.register.col.status'),
      kind: 'status',
      value: (r) => t(`assets.reports.status.${str(r.status)}`),
      render: (r) => (
        <Status kind={assetStatusKind(str(r.status) || 'draft')} label={t(`assets.reports.status.${str(r.status)}`)} />
      ),
    },
    { key: 'cost', header: t('assets.reports.register.col.cost'), kind: 'amount', total: true, value: (r) => chfValue(num(r.acquisitionCostRappen)), render: (r) => <Chf minor={num(r.acquisitionCostRappen)} /> },
    { key: 'accum', header: t('assets.reports.register.col.accum'), kind: 'amount', total: true, value: (r) => chfValue(num(r.accumulatedDeprRappen)), render: (r) => <Chf minor={num(r.accumulatedDeprRappen)} /> },
    { key: 'nbv', header: t('assets.reports.register.col.nbv'), kind: 'amount', total: true, value: (r) => chfValue(num(r.netBookValueRappen)), render: (r) => <Chf minor={num(r.netBookValueRappen)} /> },
  ],
    [t],
  );
  return (
    <ReportBody
      filters={
        <div className="fa-filters">
          <label htmlFor="fa-rep-q">{t('assets.reports.register.search')}</label>
          <input className="field"
            id="fa-rep-q"
            type="search"
            value={q}
            placeholder={t('assets.reports.register.searchHint')}
            onChange={(e) => setQ(e.target.value)}
          />
          <ExportMenu report="register" params={{ filter: applied.length > 0 ? { q: applied } : {} }} />
        </div>
      }
      id="asset-report-register"
      caption={t('assets.reports.tab.register')}
      failed={all.error ?? null}
      onRetry={all.reload}
      errorMessage={t('assets.reports.error.transport')}
      loading={all.loading}
      columns={columns}
      rows={all.rows}
      rowKey={(r) => str(r.id)}
      loads={all.loads}
      footer={[
        { key: 'number', content: t('assets.reports.register.totals', { count: String(num(totals.count)) }) },
        { key: 'cost', minor: num(totals.costRappen) },
        { key: 'accum', minor: num(totals.accumRappen) },
        { key: 'nbv', minor: num(totals.nbvRappen) },
      ]}
      emptyTitle={t('assets.reports.empty.title')}
      emptyHint={t('assets.reports.empty.hint')}
    />
  );
}

// --- Forecast --------------------------------------------------------------------------------------

function ForecastReport() {
  const t = useT();
  const cal = useCalendarFormat();
  const [from, setFrom] = useState(thisPeriod());
  const [to, setTo] = useState(addMonths(thisPeriod(), 11));
  const [groupBy, setGroupBy] = useState('none');
  const applied = useSettled({ from, to, groupBy });
  const { data, loading, failed, reload } = useReport(
    'asset_depreciation_forecast',
    () => ({ fromPeriod: applied.from, toPeriod: applied.to, groupBy: applied.groupBy }),
    (body) => ({
      periods: rowsOf(body, 'periods'),
      total: num((body as Record<string, unknown>).totalProjectedRappen),
      reaching: num((body as Record<string, unknown>).assetsReachingResidual),
      warnings: Array.isArray((body as Record<string, unknown>).warnings) ? ((body as Record<string, unknown>).warnings as string[]) : [],
    }),
    [applied],
  );
  const columns: DataTableColumn<Row>[] = [
    { key: 'period', header: t('assets.reports.forecast.col.period'), render: (r) => cal.month(str(r.period)) },
    { key: 'amount', header: t('assets.reports.forecast.col.amount'), numeric: true, render: (r) => money(num(r.totalAmountRappen)) },
  ];
  if (isRightRefusal(failed)) return <Refused error={failed} />;
  return (
    <>
      <div className="fa-filters">
        <label htmlFor="fa-fc-from">{t('assets.reports.forecast.from')}</label>
        <MonthField id="fa-fc-from" value={from} onChange={(v) => setFrom(v)} />
        <label htmlFor="fa-fc-to">{t('assets.reports.forecast.to')}</label>
        <MonthField id="fa-fc-to" value={to} onChange={(v) => setTo(v)} />
        <label htmlFor="fa-fc-group">{t('assets.reports.forecast.groupBy')}</label>
        <Select
          id="fa-fc-group"
          value={groupBy}
          onChange={(value) => setGroupBy(value)}
          options={[
            { value: 'none', label: t('assets.reports.forecast.group.none') },
            { value: 'category', label: t('assets.reports.forecast.group.category') },
            { value: 'location', label: t('assets.reports.forecast.group.location') },
          ]}
          ariaLabel={t('assets.reports.forecast.groupBy')}
        />
        <ExportMenu report="forecast" params={{ fromPeriod: applied.from, toPeriod: applied.to, groupBy: applied.groupBy }} />
      </div>
      {(data?.warnings ?? []).includes('production_data_required') && (
        <div className="fa-note" role="status">
          {t('assets.reports.forecast.productionDataRequired')}
        </div>
      )}
      {failed !== null && <ErrorBanner context="read" error={failed} message={t('assets.reports.forecast.invalidPeriodRange')} onRetry={() => void reload()} />}
      {(data?.periods.length ?? 0) > 0 && !loading && (
        <p className="fa-hint">
          {t('assets.reports.forecast.summary', {
            total: money(num(data?.total)),
            reaching: String(num(data?.reaching)),
          })}
        </p>
      )}
      <DataTable
        columns={columns}
        rows={data?.periods ?? []}
        rowKey={(r) => str(r.period)}
        loading={loading}
        footer={
          (data?.periods.length ?? 0) > 0
            ? [{ key: 'amount', content: money(num(data?.total)) }]
            : undefined
        }
        emptyState={<EmptyState title={t('assets.reports.empty.title')} hint={t('assets.reports.forecast.emptyHint')} />}
      />
    </>
  );
}

// --- Disposals -------------------------------------------------------------------------------------

function DisposalsReport() {
  const t = useT();
  const [from, setFrom] = useState(yearStart());
  const [to, setTo] = useState(yearEnd());
  const applied = useSettled({ from, to });
  const { data, loading, failed, reload } = useReport(
    'asset_disposal_summary',
    () => ({ fromDate: applied.from, toDate: applied.to }),
    (body) => ({ disposals: rowsOf(body, 'disposals'), totals: (body as Record<string, unknown>).totals ?? {} }),
    [applied],
  );
  const totals = (data?.totals ?? {}) as Record<string, unknown>;
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    {
      key: 'asset',
      name: true,
      header: t('assets.reports.disposals.col.asset'),
      value: assetText,
      render: (r) => (
        <>
          <span className="fa-code">{str(r.assetNumber)}</span> {str(r.name)}
        </>
      ),
    },
    { key: 'date', header: t('assets.reports.disposals.col.date'), kind: 'date', value: (r) => str(r.disposalDate) },
    { key: 'nbv', header: t('assets.reports.disposals.col.nbv'), kind: 'amount', value: (r) => chfValue(num(r.nbvAtDisposalRappen)), render: (r) => <Chf minor={num(r.nbvAtDisposalRappen)} /> },
    { key: 'proceeds', header: t('assets.reports.disposals.col.proceeds'), kind: 'amount', total: true, value: (r) => chfValue(num(r.proceedsRappen)), render: (r) => <Chf minor={num(r.proceedsRappen)} /> },
    {
      key: 'gainLoss',
      header: t('assets.reports.disposals.col.gainLoss'),
      kind: 'amount',
      total: true,
      value: (r) => chfValue(num(r.gainLossRappen)),
      render: (r) => {
        const gl = num(r.gainLossRappen);
        return <span className={gl > 0 ? 'fa-gain' : gl < 0 ? 'fa-loss' : undefined}><Chf minor={gl} /></span>;
      },
    },
  ],
    [t],
  );
  return (
    <ReportBody
      id="asset-report-disposals"
      caption={t('assets.reports.tab.disposals')}
      filters={
        <div className="fa-filters">
          <label htmlFor="fa-dp-from">{t('assets.reports.range.from')}</label>
          <DateField id="fa-dp-from" value={from || null} onChange={(v) => setFrom(v ?? '')} />
          <label htmlFor="fa-dp-to">{t('assets.reports.range.to')}</label>
          <DateField id="fa-dp-to" value={to || null} onChange={(v) => setTo(v ?? '')} />
          <ExportMenu report="disposals" params={{ fromDate: applied.from, toDate: applied.to }} />
        </div>
      }
      failed={failed}
      onRetry={() => void reload()}
      errorMessage={t('assets.reports.error.transport')}
      loading={loading}
      columns={columns}
      rows={data?.disposals ?? []}
      rowKey={(r) => str(r.transactionId)}
      footer={[
        { key: 'asset', content: t('assets.reports.disposals.totals', { count: String(num(totals.count)) }) },
        { key: 'proceeds', minor: num(totals.proceedsRappen) },
        { key: 'gainLoss', minor: num(totals.netGainLossRappen), tone: num(totals.netGainLossRappen) >= 0 ? 'fa-gain' : 'fa-loss' },
      ]}
      emptyTitle={t('assets.reports.disposals.emptyTitle')}
      emptyHint={t('assets.reports.disposals.emptyHint')}
    />
  );
}

// --- Acquisitions ----------------------------------------------------------------------------------

function AcquisitionsReport() {
  const t = useT();
  const [from, setFrom] = useState(yearStart());
  const [to, setTo] = useState(yearEnd());
  const applied = useSettled({ from, to });
  const { data, loading, failed, reload } = useReport(
    'asset_acquisition_summary',
    () => ({ fromDate: applied.from, toDate: applied.to }),
    (body) => ({ acquisitions: rowsOf(body, 'acquisitions'), totals: (body as Record<string, unknown>).totals ?? {} }),
    [applied],
  );
  const totals = (data?.totals ?? {}) as Record<string, unknown>;
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    {
      key: 'asset',
      name: true,
      header: t('assets.reports.acquisitions.col.asset'),
      value: assetText,
      render: (r) => (
        <>
          <span className="fa-code">{str(r.assetNumber)}</span> {str(r.name)}
        </>
      ),
    },
    { key: 'date', header: t('assets.reports.acquisitions.col.date'), kind: 'date', value: (r) => str(r.acquisitionDate) },
    { key: 'category', header: t('assets.reports.acquisitions.col.category'), kind: 'category', value: (r) => str(r.categoryCode) },
    { key: 'source', header: t('assets.reports.acquisitions.col.source'), kind: 'category', value: (r) => t(`assets.reports.acquisitions.source.${str(r.source)}`) },
    { key: 'cost', header: t('assets.reports.acquisitions.col.cost'), kind: 'amount', total: true, value: (r) => chfValue(num(r.costRappen)), render: (r) => <Chf minor={num(r.costRappen)} /> },
  ],
    [t],
  );
  return (
    <ReportBody
      id="asset-report-acquisitions"
      caption={t('assets.reports.tab.acquisitions')}
      filters={
        <div className="fa-filters">
          <label htmlFor="fa-ac-from">{t('assets.reports.range.from')}</label>
          <DateField id="fa-ac-from" value={from || null} onChange={(v) => setFrom(v ?? '')} />
          <label htmlFor="fa-ac-to">{t('assets.reports.range.to')}</label>
          <DateField id="fa-ac-to" value={to || null} onChange={(v) => setTo(v ?? '')} />
          <ExportMenu report="acquisitions" params={{ fromDate: applied.from, toDate: applied.to }} />
        </div>
      }
      failed={failed}
      onRetry={() => void reload()}
      errorMessage={t('assets.reports.error.transport')}
      loading={loading}
      columns={columns}
      rows={data?.acquisitions ?? []}
      rowKey={(r) => str(r.transactionId)}
      footer={[
        { key: 'asset', content: t('assets.reports.acquisitions.totals', { count: String(num(totals.count)) }) },
        { key: 'cost', minor: num(totals.costRappen) },
      ]}
      emptyTitle={t('assets.reports.acquisitions.emptyTitle')}
      emptyHint={t('assets.reports.acquisitions.emptyHint')}
    />
  );
}

// --- NBV by dimension ------------------------------------------------------------------------------

function NbvReport() {
  const t = useT();
  const [groupBy, setGroupBy] = useState('category');
  const applied = useSettled(groupBy);
  const { data, loading, failed, reload } = useReport(
    'asset_nbv_summary',
    () => ({ groupBy: applied }),
    (body) => ({ groups: rowsOf(body, 'groups'), grandTotal: (body as Record<string, unknown>).grandTotal ?? {} }),
    [applied],
  );
  const total = (data?.grandTotal ?? {}) as Record<string, unknown>;
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    { key: 'group', name: true, header: t('assets.reports.nbv.col.group'), value: (r) => str(r.key) },
    { key: 'count', header: t('assets.reports.nbv.col.count'), kind: 'number', total: true, value: (r) => num(r.count), render: (r) => num(r.count) },
    { key: 'cost', header: t('assets.reports.nbv.col.cost'), kind: 'amount', total: true, value: (r) => chfValue(num(r.sumCostRappen)), render: (r) => <Chf minor={num(r.sumCostRappen)} /> },
    { key: 'accum', header: t('assets.reports.nbv.col.accum'), kind: 'amount', total: true, value: (r) => chfValue(num(r.sumAccumRappen)), render: (r) => <Chf minor={num(r.sumAccumRappen)} /> },
    { key: 'nbv', header: t('assets.reports.nbv.col.nbv'), kind: 'amount', total: true, value: (r) => chfValue(num(r.sumNbvRappen)), render: (r) => <Chf minor={num(r.sumNbvRappen)} /> },
  ],
    [t],
  );
  return (
    <ReportBody
      id="asset-report-nbv"
      caption={t('assets.reports.tab.nbv')}
      filters={
        <div className="fa-filters">
          <label htmlFor="fa-nbv-group">{t('assets.reports.nbv.groupBy')}</label>
          <Select
            id="fa-nbv-group"
            value={groupBy}
            onChange={(value) => setGroupBy(value)}
            options={[
              { value: 'category', label: t('assets.reports.nbv.group.category') },
              { value: 'location', label: t('assets.reports.nbv.group.location') },
              { value: 'status', label: t('assets.reports.nbv.group.status') },
              { value: 'method', label: t('assets.reports.nbv.group.method') },
            ]}
            ariaLabel={t('assets.reports.nbv.groupBy')}
          />
          <ExportMenu report="nbv" params={{ groupBy: applied }} />
        </div>
      }
      failed={failed}
      onRetry={() => void reload()}
      errorMessage={t('assets.reports.error.transport')}
      loading={loading}
      columns={columns}
      rows={data?.groups ?? []}
      rowKey={(r) => str(r.key)}
      footer={[
        { key: 'group', content: t('assets.reports.nbv.totalLabel') },
        { key: 'count', content: num(total.count) },
        { key: 'cost', minor: num(total.sumCostRappen) },
        { key: 'accum', minor: num(total.sumAccumRappen) },
        { key: 'nbv', minor: num(total.sumNbvRappen) },
      ]}
      emptyTitle={t('assets.reports.empty.title')}
      emptyHint={t('assets.reports.empty.hint')}
    />
  );
}

// --- End of life -----------------------------------------------------------------------------------

function EndOfLifeReport() {
  const t = useT();
  const [months, setMonths] = useState('12');
  const [status, setStatus] = useState('approaching');
  const applied = useSettled({ months, status });
  const { data, loading, failed, reload } = useReport(
    'asset_end_of_life_list',
    () =>
      applied.status === 'fully_depreciated'
        ? { status: 'fully_depreciated' }
        : { status: 'approaching', withinMonths: Number(applied.months) || 12 },
    (body) => ({ assets: rowsOf(body, 'assets'), mode: str((body as Record<string, unknown>).mode) }),
    [applied],
  );
  const approaching = data?.mode === 'approaching';
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    {
      key: 'asset',
      name: true,
      header: t('assets.reports.endOfLife.col.asset'),
      value: (r) => `${str(r.number)} ${str(r.name)}`,
      render: (r) => (
        <>
          <span className="fa-code">{str(r.number)}</span> {str(r.name)}
        </>
      ),
    },
    { key: 'nbv', header: t('assets.reports.endOfLife.col.nbv'), kind: 'amount', value: (r) => chfValue(num(r.netBookValueRappen)), render: (r) => <Chf minor={num(r.netBookValueRappen)} /> },
    ...(approaching
      ? ([
          { key: 'remaining', header: t('assets.reports.endOfLife.col.remaining'), kind: 'number', value: (r: Row) => num(r.remainingMonths), render: (r: Row) => num(r.remainingMonths) },
          { key: 'next', header: t('assets.reports.endOfLife.col.next'), kind: 'amount', value: (r: Row) => chfValue(num(r.nextDepreciationRappen)), render: (r: Row) => <Chf minor={num(r.nextDepreciationRappen)} /> },
        ] as TableColumn<Row>[])
      : []),
  ],
    [t, approaching],
  );
  return (
    <ReportBody
      id="asset-report-end-of-life"
      caption={t('assets.reports.tab.endOfLife')}
      filters={
        <div className="fa-filters">
          <label htmlFor="fa-eol-status">{t('assets.reports.endOfLife.mode')}</label>
          <Select
            id="fa-eol-status"
            value={status}
            onChange={(value) => setStatus(value)}
            options={[
              { value: 'approaching', label: t('assets.reports.endOfLife.approaching') },
              { value: 'fully_depreciated', label: t('assets.reports.endOfLife.fullyDepreciated') },
            ]}
            ariaLabel={t('assets.reports.endOfLife.mode')}
          />
          {status === 'approaching' && (
            <>
              <label htmlFor="fa-eol-months">{t('assets.reports.endOfLife.withinMonths')}</label>
              <input className="field" id="fa-eol-months" type="number" min={1} max={60} value={months} onChange={(e) => setMonths(e.target.value)} />
            </>
          )}
          <ExportMenu
            report="end_of_life"
            params={
              applied.status === 'fully_depreciated'
                ? { status: 'fully_depreciated' }
                : { status: 'approaching', withinMonths: Number(applied.months) || 12 }
            }
          />
        </div>
      }
      failed={failed}
      onRetry={() => void reload()}
      errorMessage={t('assets.reports.error.transport')}
      loading={loading}
      columns={columns}
      rows={data?.assets ?? []}
      rowKey={(r) => str(r.assetId)}
      emptyTitle={t('assets.reports.endOfLife.emptyTitle')}
      emptyHint={t('assets.reports.endOfLife.emptyHint')}
    />
  );
}

// --- D241: the yearly field shared by the Swiss reports ------------------------------------------------

function YearField({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  const t = useT();
  return (
    <>
      <label htmlFor={id}>{t('assets.reports.year')}</label>
      <input className="field" id={id} type="number" min={1990} max={2100} value={value} onChange={(e) => onChange(e.target.value)} />
    </>
  );
}

const assetCell = (r: Row) => (
  <>
    <span className="fa-code">{str(r.number)}</span> {str(r.name)}
  </>
);

// --- D241 an-rep-spiegel: the Anlagespiegel ---------------------------------------------------------

/**
 * The compact Anlagespiegel reads in BOOK values: Buchwert 01.01 + Zugänge - Abgänge + Übrige - Abschreibung =
 * Buchwert 31.12, on every row and the Total (critic round 1, 26.11.2026). Each column is built from EVERY engine
 * term that moves the book value (asset_schedule_report, reports.ts `lineOf`), never from the one that happened to
 * move in the last case found. Every *Rappen field the engine's row carries, and the compact column it feeds; a test
 * fails the day the engine sends a field missing here (AssetScheduleCompact.engine.probe.test.tsx).
 */
export const COMPACT_FEEDS = {
  openingCostRappen: 'openingNbv (inside openingNbvRappen)',
  openingAccumRappen: 'openingNbv (inside openingNbvRappen)',
  openingNbvRappen: 'openingNbv',
  additionsRappen: 'additions (+)',
  accumTransferredInRappen: 'additions (-): the depreciation an opening balance brought with it (H07)',
  disposalsCostRappen: 'disposals (+)',
  accumOnDisposalsRappen: 'disposals (-): the depreciation removed with the disposed cost',
  otherCostRappen: 'other (+): revaluation, adjustment, a split moving cost',
  otherAccumRappen: 'other (-): their accumulated depreciation',
  depreciationRappen: 'depreciation',
  plannedDepreciationRappen: 'depreciation (a part of depreciationRappen)',
  extraDepreciationRappen: 'depreciation (a part of depreciationRappen)',
  impairmentRappen: 'depreciation (a part of depreciationRappen)',
  closingCostRappen: 'closingNbv (inside closingNbvRappen)',
  closingAccumRappen: 'closingNbv (inside closingNbvRappen)',
  closingNbvRappen: 'closingNbv',
} as const;

/** The four compact movement columns of one engine row, each a difference of the engine's own terms. */
export function compactFigures(r: Record<string, unknown>): { additions: number; disposals: number; other: number; depreciation: number } {
  const n = (k: keyof typeof COMPACT_FEEDS): number => (typeof r[k] === 'number' ? (r[k] as number) : 0);
  return {
    additions: n('additionsRappen') - n('accumTransferredInRappen'),
    disposals: n('disposalsCostRappen') - n('accumOnDisposalsRappen'),
    other: n('otherCostRappen') - n('otherAccumRappen'),
    depreciation: n('depreciationRappen'),
  };
}

/**
 * The Anlagespiegel. `compact` is the kept option C's right side while no asset is chosen (STOP 3, 42 to 45): the
 * pick's seven columns, CHF once beside the title, the class name on one line (its full words on hover), the
 * classes' reconciliation state and the way to the year's run. Every figure is the engine's own line.
 */
export function ScheduleReport({ compact = false }: { compact?: boolean } = {}) {
  const t = useT();
  const [year, setYear] = useState(thisYear());
  const applied = useSettled(year);
  const { data, loading, failed, reload } = useReport(
    'asset_schedule_report',
    () => (compact ? { year: applied, includeAssets: true } : { year: applied }),
    (body) => ({
      categories: rowsOf(body, 'categories'),
      total: ((body as Record<string, unknown>).total ?? {}) as Row,
      reconciles: (body as Record<string, unknown>).reconciles === true,
    }),
    [applied, compact],
  );
  const total = data?.total ?? {};
  const m = (k: string) => (r: Row) => money(num(r[k]));
  const f = (k: string) => (r: Row) => figure(num(r[k]));
  const categoryCell = (r: Row) => (
    <span className={compact ? 'fa-lead' : undefined} title={`${str(r.categoryCode)} ${str(r.categoryName)}`}>
      <span className="fa-code">{str(r.categoryCode)}</span> {str(r.categoryName)}
    </span>
  );
  const columns: DataTableColumn<Row>[] = compact
    ? [
        { key: 'category', header: t('assets.reports.schedule.col.category'), fill: '12rem', render: categoryCell },
        { key: 'count', header: t('assets.reports.schedule.col.count'), numeric: true, render: (r) => (Array.isArray(r.assets) ? String(r.assets.length) : '') },
        { key: 'openingNbv', header: t('assets.reports.schedule.col.openingNbvOn', { date: formatDate(`${applied}-01-01`) }), numeric: true, render: f('openingNbvRappen') },
        { key: 'additions', header: t('assets.reports.schedule.col.additions'), numeric: true, render: (r) => figure(compactFigures(r).additions) },
        { key: 'disposals', header: t('assets.reports.schedule.col.disposals'), numeric: true, render: (r) => figure(compactFigures(r).disposals) },
        { key: 'other', header: t('assets.reports.schedule.col.other'), numeric: true, render: (r) => figure(compactFigures(r).other) },
        { key: 'depreciation', header: t('assets.reports.schedule.col.depreciation'), numeric: true, render: (r) => figure(compactFigures(r).depreciation) },
        { key: 'closingNbv', header: t('assets.reports.schedule.col.closingNbvOn', { date: formatDate(`${applied}-12-31`) }), numeric: true, render: f('closingNbvRappen') },
      ]
    : [
        { key: 'category', header: t('assets.reports.schedule.col.category'), fill: '12rem', render: categoryCell },
        { key: 'openingCost', header: t('assets.reports.schedule.col.openingCost'), numeric: true, render: m('openingCostRappen') },
        { key: 'additions', header: t('assets.reports.schedule.col.additions'), numeric: true, render: m('additionsRappen') },
        { key: 'disposals', header: t('assets.reports.schedule.col.disposals'), numeric: true, render: m('disposalsCostRappen') },
        { key: 'closingCost', header: t('assets.reports.schedule.col.closingCost'), numeric: true, render: m('closingCostRappen') },
        { key: 'openingAccum', header: t('assets.reports.schedule.col.openingAccum'), numeric: true, render: m('openingAccumRappen') },
        { key: 'depreciation', header: t('assets.reports.schedule.col.depreciation'), numeric: true, render: m('depreciationRappen') },
        { key: 'closingAccum', header: t('assets.reports.schedule.col.closingAccum'), numeric: true, render: m('closingAccumRappen') },
        { key: 'closingNbv', header: t('assets.reports.schedule.col.closingNbv'), numeric: true, render: m('closingNbvRappen') },
      ];
  if (isRightRefusal(failed)) return <Refused error={failed} />;
  if (compact) {
    const cats = data?.categories ?? [];
    const ok = cats.filter((c) => c.reconciles === true).length;
    const off = cats.length - ok;
    const ff = (k: string, field: string): DataTableFooterCell => ({ key: k, content: figure(num(total[field])) });
    return (
      <section className="fa-spiegel" aria-label={t('assets.reports.tab.schedule')}>
        <div className="fa-spiegel-head">
          <h2 className="fa-record-name">
            {t('assets.reports.schedule.titleYear', { year: applied })} <span className="fa-mute fa-spiegel-cur">CHF</span>
          </h2>
          <YearField id="fa-spg-year" value={year} onChange={setYear} />
          <ExportMenu report="schedule" params={{ year: applied }} />
        </div>
        {failed !== null && <ErrorBanner context="read" error={failed} message={t('assets.reports.error.transport')} onRetry={() => void reload()} />}
        <DataTable
          columns={columns}
          rows={cats}
          rowKey={(r) => str(r.categoryId)}
          loading={loading}
          footer={
            cats.length > 0
              ? [
                  { key: 'category', content: t('assets.reports.totalLabel') },
                  { key: 'count', content: String(cats.reduce((n, c) => n + (Array.isArray(c.assets) ? c.assets.length : 0), 0)) },
                  ff('openingNbv', 'openingNbvRappen'),
                  { key: 'additions', content: figure(compactFigures(total).additions) },
                  { key: 'disposals', content: figure(compactFigures(total).disposals) },
                  { key: 'other', content: figure(compactFigures(total).other) },
                  { key: 'depreciation', content: figure(compactFigures(total).depreciation) },
                  ff('closingNbv', 'closingNbvRappen'),
                ]
              : undefined
          }
          emptyState={<EmptyState title={t('assets.reports.empty.title')} hint={t('assets.reports.empty.hint')} />}
        />
        {data !== null && cats.length > 0 && (
          <div className="fa-spiegel-foot">
            <Status kind="success" label={t('assets.reports.schedule.reconciled', { n: String(ok) })} />
            {off > 0 && <Status kind="warn" label={t('assets.reports.schedule.differs', { n: String(off) })} />}
            <Link className="btn btn--secondary fa-spiegel-run" to="/depreciation-runs">
              {t('assets.reports.schedule.toRun', { year: applied })}
            </Link>
          </div>
        )}
      </section>
    );
  }
  const foot = (k: string, field: string): DataTableFooterCell => ({ key: k, content: money(num(total[field])) });
  return (
    <>
      <div className="fa-filters">
        <YearField id="fa-spg-year" value={year} onChange={setYear} />
        <ExportMenu report="schedule" params={{ year: applied }} />
      </div>
      {data !== null && !data.reconciles && !loading && (
        <div className="fa-note" role="alert">
          {t('assets.reports.schedule.reconcileFailed')}
        </div>
      )}
      {failed !== null && <ErrorBanner context="read" error={failed} message={t('assets.reports.error.transport')} onRetry={() => void reload()} />}
      <DataTable
        columns={columns}
        rows={data?.categories ?? []}
        rowKey={(r) => str(r.categoryId)}
        loading={loading}
        footer={
          (data?.categories.length ?? 0) > 0
            ? [
                { key: 'category', content: t('assets.reports.totalLabel') },
                foot('openingCost', 'openingCostRappen'),
                foot('additions', 'additionsRappen'),
                foot('disposals', 'disposalsCostRappen'),
                foot('closingCost', 'closingCostRappen'),
                foot('openingAccum', 'openingAccumRappen'),
                foot('depreciation', 'depreciationRappen'),
                foot('closingAccum', 'closingAccumRappen'),
                foot('closingNbv', 'closingNbvRappen'),
              ]
            : undefined
        }
        emptyState={<EmptyState title={t('assets.reports.empty.title')} hint={t('assets.reports.empty.hint')} />}
      />
    </>
  );
}

// --- D241 an-rep-tax-schedule ------------------------------------------------------------------------

function TaxScheduleReport() {
  const t = useT();
  const [year, setYear] = useState(thisYear());
  const applied = useSettled(year);
  const { data, loading, failed, reload } = useReport(
    'asset_tax_schedule_report',
    () => ({ year: applied }),
    (body) => ({ assets: rowsOf(body, 'assets'), totals: ((body as Record<string, unknown>).totals ?? {}) as Row }),
    [applied],
  );
  const totals = data?.totals ?? {};
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    { key: 'asset', name: true, header: t('assets.reports.taxSchedule.col.asset'), value: assetText, render: assetCell },
    { key: 'date', header: t('assets.reports.taxSchedule.col.date'), kind: 'date', value: (r) => str(r.acquisitionDate) },
    { key: 'cost', header: t('assets.reports.taxSchedule.col.cost'), kind: 'amount', total: true, value: (r) => chfValue(num(r.costRappen)), render: (r) => <Chf minor={num(r.costRappen)} /> },
    { key: 'writtenOff', header: t('assets.reports.taxSchedule.col.writtenOff'), kind: 'amount', total: true, value: (r) => chfValue(num(r.writtenOffRappen)), render: (r) => <Chf minor={num(r.writtenOffRappen)} /> },
    { key: 'remaining', header: t('assets.reports.taxSchedule.col.remaining'), kind: 'amount', total: true, value: (r) => chfValue(num(r.remainingRappen)), render: (r) => <Chf minor={num(r.remainingRappen)} /> },
  ],
    [t],
  );
  return (
    <ReportBody
      id="asset-report-tax-schedule"
      caption={t('assets.reports.tab.taxSchedule')}
      filters={
        <div className="fa-filters">
          <YearField id="fa-tsr-year" value={year} onChange={setYear} />
          <ExportMenu report="tax_schedule" params={{ year: applied }} />
        </div>
      }
      failed={failed}
      onRetry={() => void reload()}
      errorMessage={t('assets.reports.error.transport')}
      loading={loading}
      columns={columns}
      rows={data?.assets ?? []}
      rowKey={(r) => str(r.assetId)}
      footer={[
        { key: 'asset', content: t('assets.reports.totalLabel') },
        { key: 'cost', minor: num(totals.costRappen) },
        { key: 'writtenOff', minor: num(totals.writtenOffRappen) },
        { key: 'remaining', minor: num(totals.remainingRappen) },
      ]}
      emptyTitle={t('assets.reports.taxSchedule.emptyTitle')}
      emptyHint={t('assets.reports.taxSchedule.emptyHint')}
    />
  );
}

// --- D241 an-ch-tax-allowable ------------------------------------------------------------------------

function TaxAllowableReport() {
  const t = useT();
  const [year, setYear] = useState(thisYear());
  const applied = useSettled(year);
  const { data, loading, failed, reload } = useReport(
    'asset_tax_allowable_report',
    () => ({ year: applied }),
    (body) => ({ assets: rowsOf(body, 'assets'), totals: ((body as Record<string, unknown>).totals ?? {}) as Row }),
    [applied],
  );
  const totals = data?.totals ?? {};
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    { key: 'asset', name: true, header: t('assets.reports.taxAllowable.col.asset'), value: assetText, render: assetCell },
    { key: 'basis', header: t('assets.reports.taxAllowable.col.basis'), kind: 'category', value: (r) => t(`assets.reports.taxAllowable.basis.${str(r.basis) || 'cost'}`) },
    { key: 'rate', header: t('assets.reports.taxAllowable.col.rate'), kind: 'number', value: (r) => (typeof r.rateBp === 'number' ? r.rateBp / 100 : null), render: (r) => (typeof r.rateBp === 'number' ? `${r.rateBp / 100} %` : '') },
    { key: 'months', header: t('assets.reports.taxAllowable.col.months'), kind: 'number', value: (r) => num(r.monthsHeld), render: (r) => num(r.monthsHeld) },
    {
      key: 'max',
      header: t('assets.reports.taxAllowable.col.max'),
      kind: 'amount',
      total: true,
      value: (r) => chfValue(typeof r.maxAllowedRappen === 'number' ? r.maxAllowedRappen : null),
      render: (r) => (typeof r.maxAllowedRappen === 'number' ? <Chf minor={r.maxAllowedRappen} /> : <span className="fa-hint">{t('assets.reports.taxAllowable.noRate')}</span>),
    },
    { key: 'booked', header: t('assets.reports.taxAllowable.col.booked'), kind: 'amount', total: true, value: (r) => chfValue(num(r.bookedRappen)), render: (r) => <Chf minor={num(r.bookedRappen)} /> },
    {
      key: 'excess',
      header: t('assets.reports.taxAllowable.col.excess'),
      kind: 'amount',
      total: true,
      value: (r) => chfValue(num(r.excessRappen)),
      render: (r) => {
        const x = num(r.excessRappen);
        return <span className={x > 0 ? 'fa-loss' : undefined}><Chf minor={x} /></span>;
      },
    },
  ],
    [t],
  );
  return (
    <ReportBody
      id="asset-report-tax-allowable"
      caption={t('assets.reports.tab.taxAllowable')}
      filters={
        <div className="fa-filters">
          <YearField id="fa-tar-year" value={year} onChange={setYear} />
          <ExportMenu report="tax_allowable" params={{ year: applied }} />
        </div>
      }
      failed={failed}
      onRetry={() => void reload()}
      errorMessage={t('assets.reports.error.transport')}
      loading={loading}
      columns={columns}
      rows={data?.assets ?? []}
      rowKey={(r) => str(r.assetId)}
      footer={[
        { key: 'asset', content: t('assets.reports.totalLabel') },
        { key: 'max', minor: num(totals.maxAllowedRappen) },
        { key: 'booked', minor: num(totals.bookedRappen) },
        { key: 'excess', minor: num(totals.excessRappen) },
      ]}
      emptyTitle={t('assets.reports.taxAllowable.emptyTitle')}
      emptyHint={t('assets.reports.taxAllowable.emptyHint')}
    />
  );
}

// --- D241 an-ch-anhang -----------------------------------------------------------------------------

function AnhangReport() {
  const t = useT();
  const [asOf, setAsOf] = useState(yearEnd());
  const applied = useSettled(asOf);
  const { data, loading, failed, reload } = useReport(
    'asset_anhang_report',
    () => ({ asOf: applied }),
    (body) => {
      const b = body as Record<string, Row>;
      return { pledged: b.pledged ?? {}, retention: b.retentionOfTitle ?? {}, leasing: b.leasing ?? {} };
    },
    [applied],
  );
  const bookColumns: DataTableColumn<Row>[] = [
    { key: 'asset', header: t('assets.reports.anhang.col.asset'), render: assetCell },
    { key: 'value', header: t('assets.reports.anhang.col.value'), numeric: true, render: (r) => money(num(r.bookValueRappen)) },
  ];
  const leaseColumns: DataTableColumn<Row>[] = [
    { key: 'asset', header: t('assets.reports.anhang.col.asset'), render: assetCell },
    {
      key: 'leaseEnd',
      header: t('assets.reports.anhang.col.leaseEnd'),
      render: (r) => (
        <>
          {str(r.leaseEndDate) !== '' ? formatDate(str(r.leaseEndDate)) : ''}{' '}
          {r.endsWithinTwelveMonths === true && <Status kind="neutral" label={t('assets.reports.anhang.endsSoon')} />}
        </>
      ),
    },
    { key: 'value', header: t('assets.reports.anhang.col.value'), numeric: true, render: (r) => money(num(r.leaseRemainingRappen)) },
  ];
  const section = (title: string, block: Row | undefined, columns: DataTableColumn<Row>[], totalField: string) => (
    <section className="fa-section" aria-label={title}>
      <h3>{title}</h3>
      <DataTable
        columns={columns}
        rows={rowsOf(block ?? {}, 'assets')}
        rowKey={(r) => str(r.assetId)}
        loading={loading}
        footer={rowsOf(block ?? {}, 'assets').length > 0 ? [{ key: 'asset', content: t('assets.reports.totalLabel') }, { key: 'value', content: money(num((block ?? {})[totalField])) }] : undefined}
        emptyState={<EmptyState title={t('assets.reports.anhang.emptyTitle')} hint={t('assets.reports.anhang.emptyHint')} />}
      />
    </section>
  );
  if (isRightRefusal(failed)) return <Refused error={failed} />;
  return (
    <>
      <div className="fa-filters">
        <label htmlFor="fa-anh-asof">{t('assets.reports.asOf')}</label>
        <DateField id="fa-anh-asof" value={asOf || null} onChange={(v) => setAsOf(v ?? '')} />
        <ExportMenu report="anhang" params={{ asOf: applied }} />
      </div>
      {failed !== null && <ErrorBanner context="read" error={failed} message={t('assets.reports.error.transport')} onRetry={() => void reload()} />}
      {section(t('assets.reports.anhang.pledged'), data?.pledged, bookColumns, 'totalBookValueRappen')}
      {section(t('assets.reports.anhang.retention'), data?.retention, bookColumns, 'totalBookValueRappen')}
      {section(t('assets.reports.anhang.leasing'), data?.leasing, leaseColumns, 'totalRemainingRappen')}
    </>
  );
}

// --- D241 an-stamm-insurance -----------------------------------------------------------------------

function InsuranceReport() {
  const t = useT();
  const { data, loading, failed, reload } = useReport(
    'asset_insurance_list',
    () => ({}),
    (body) => ({
      rows: rowsOf(body, 'locations').flatMap((g) => rowsOf(g, 'assets')),
      totals: ((body as Record<string, unknown>).totals ?? {}) as Row,
    }),
    [],
  );
  const totals = data?.totals ?? {};
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    { key: 'asset', name: true, header: t('assets.reports.insurance.col.asset'), value: assetText, render: assetCell },
    { key: 'location', header: t('assets.reports.insurance.col.location'), kind: 'category', value: (r) => str(r.locationName), blankLabel: t('assets.reports.insurance.unplaced'), render: (r) => str(r.locationName) || <span className="fa-hint">{t('assets.reports.insurance.unplaced')}</span> },
    {
      key: 'insured',
      header: t('assets.reports.insurance.col.insured'),
      kind: 'amount',
      total: true,
      value: (r) => chfValue(typeof r.insuranceValueRappen === 'number' ? r.insuranceValueRappen : null),
      render: (r) => (typeof r.insuranceValueRappen === 'number' ? <Chf minor={r.insuranceValueRappen} /> : <Status kind="warn" label={t('assets.reports.insurance.missing')} />),
    },
    { key: 'nbv', header: t('assets.reports.insurance.col.nbv'), kind: 'amount', value: (r) => chfValue(num(r.netBookValueRappen)), render: (r) => <Chf minor={num(r.netBookValueRappen)} /> },
  ],
    [t],
  );
  return (
    <ReportBody
      id="asset-report-insurance"
      caption={t('assets.reports.tab.insurance')}
      filters={
        <div className="fa-filters">
          <ExportMenu report="insurance" params={{}} />
        </div>
      }
      failed={failed}
      onRetry={() => void reload()}
      errorMessage={t('assets.reports.error.transport')}
      loading={loading}
      columns={columns}
      rows={data?.rows ?? []}
      rowKey={(r) => str(r.assetId)}
      footer={[
        { key: 'asset', content: t('assets.reports.totalLabel') },
        { key: 'insured', minor: num(totals.insuredRappen) },
      ]}
      emptyTitle={t('assets.reports.insurance.emptyTitle')}
      emptyHint={t('assets.reports.insurance.emptyHint')}
    />
  );
}

// --- D241 an-io-import -----------------------------------------------------------------------------

interface AccountRow {
  id: string;
  number: string;
  name: string;
  type: string;
}

function parseAccounts(body: unknown): AccountRow[] {
  return rowsOf(body, 'accounts')
    .filter((a) => a.archived !== true)
    .map((a) => ({ id: str(a.id), number: str(a.number), name: str(a.name), type: str(a.type) }));
}

const importStatusKind = (s: string) => (s === 'create' ? 'success' : s === 'error' ? 'danger' : 'neutral');

/**
 * an-io-import: the register of a previous program. The file is checked first (the engine's dry run,
 * which writes nothing); "Übernehmen" commits exactly that file under one idempotency key, so a double
 * click posts once. The offset account offers only equity and liability accounts, the two the opening
 * accepts.
 */
function ImportPanel() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [csv, setCsv] = useState<string | null>(null);
  const [cutover, setCutover] = useState(yearStart());
  const [offset, setOffset] = useState('');
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [plan, setPlan] = useState<{ rows: Row[]; totals: Row; committed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const key = useIdempotencyKey(['asset_import', csv, cutover, offset]);

  useEffect(() => {
    if (workspaceId === null) return;
    void client.call('list_accounts', { workspaceId }).then((res) => {
      if (!isErr(res.body)) setAccounts(parseAccounts(res.body).filter((a) => a.type === 'equity' || a.type === 'liability'));
    });
  }, [client, workspaceId]);

  const call = async (commit: boolean, text: string | null = csv) => {
    if (workspaceId === null || text === null) return;
    setBusy(true);
    setFailed(false);
    // The check is the read twin (it keeps nothing); the takeover is the one write, under one key.
    const base = { workspaceId, csv: text, cutoverDate: cutover, ...(offset !== '' ? { offsetAccountId: offset } : {}) };
    const res = commit
      ? await client.call('asset_import', { ...base, commit: true, idempotencyKey: key })
      : await client.call('asset_import_check', base);
    setBusy(false);
    if (isErr(res.body)) {
      setFailed(true);
      const rows = (res.body as { rows?: unknown }).rows;
      if (Array.isArray(rows)) setPlan({ rows: rows as Row[], totals: {}, committed: false });
      return;
    }
    const b = res.body as Record<string, unknown>;
    setPlan({ rows: rowsOf(b, 'rows'), totals: (b.totals ?? {}) as Row, committed: b.committed === true });
  };

  const onFiles = (files: File[]) => {
    const f = files[0];
    if (f === undefined) return;
    void f.text().then((text) => {
      setCsv(text);
      setPlan(null);
      void call(false, text);
    });
  };

  const totals = plan?.totals ?? {};
  const errorsOf = (r: Row): string =>
    Array.isArray(r.errors) ? (r.errors as Row[]).map((e) => `${str(e.field)}: ${str(e.code)}`).join(', ') : '';
  const columns = useMemo<TableColumn<Row>[]>(
    () => [
    { key: 'number', name: true, header: t('assets.import.col.number'), value: (r) => str(r.number), render: (r) => <span className="fa-code">{str(r.number)}</span> },
    { key: 'name', name: true, fill: true, header: t('assets.import.col.name'), value: (r) => str(r.name) },
    { key: 'status', header: t('assets.import.col.status'), kind: 'status', value: (r) => t(`assets.import.status.${str(r.status) || 'error'}`), render: (r) => <Status kind={importStatusKind(str(r.status))} label={t(`assets.import.status.${str(r.status) || 'error'}`)} /> },
    { key: 'cost', header: t('assets.import.col.cost'), kind: 'amount', value: (r) => chfValue(num(r.costRappen)), render: (r) => <Chf minor={num(r.costRappen)} /> },
    { key: 'accum', header: t('assets.import.col.accum'), kind: 'amount', value: (r) => chfValue(num(r.accumulatedDeprRappen)), render: (r) => <Chf minor={num(r.accumulatedDeprRappen)} /> },
    { key: 'errors', header: t('assets.import.col.errors'), value: errorsOf },
  ],
    [t],
  );
  // The takeover takes every row of the file, so no row may be out of sight: the list sorts and does not filter.
  const list = useTableList<Row>({ id: 'asset-import', columns, rows: plan?.rows ?? [], rowKey: (r) => `${num(r.index)}-${str(r.number)}`, loads: 'all', filterable: false });
  // `assets.import_error_rows`: with `skip` the good rows may be taken over while others are in error.
  const skipErrors = useSettingValue('assets.import_error_rows') === 'skip';
  const canCommit = plan !== null && !plan.committed && (skipErrors || num(totals.error) === 0) && num(totals.create) > 0 && !busy;
  return (
    <>
      <div className="fa-filters">
        <label htmlFor="fa-imp-cutover">{t('assets.import.cutover')}</label>
        <DateField draft id="fa-imp-cutover" value={cutover || null} onChange={(v) => setCutover(v ?? '')} />
        <label htmlFor="fa-imp-offset">{t('assets.import.offset')}</label>
        <AccountCombobox id="fa-imp-offset" ariaLabel={t('assets.import.offset')} accounts={accounts} value={offset} onChange={setOffset} />
        <FileDrop variant="button" accept=".csv,text/csv,text/plain" onFiles={onFiles} label={t('assets.import.file')} prompt={t('assets.import.prompt')} />
        {csv !== null && (
          <IconButton icon="refresh" small context={t('assets.import.check')} onClick={() => void call(false)} disabled={busy} />
        )}
        <button type="button" className="btn btn--primary" disabled={!canCommit} onClick={() => void call(true)}>
          {t('assets.import.commit')}
        </button>
      </div>
      {failed && <ErrorBanner message={t('assets.import.failed')} onRetry={() => void call(false)} />}
      {plan !== null && (
        <p className="fa-hint" role="status">
          {plan.committed
            ? t('assets.import.done', { count: String(num(totals.create)) })
            : t('assets.import.summary', { create: String(num(totals.create)), exists: String(num(totals.exists)), error: String(num(totals.error)) })}
        </p>
      )}
      <DataTable
        list={list}
        caption={t('assets.reports.tab.import')}
        loading={busy && plan === null}
        emptyState={<EmptyState title={t('assets.import.emptyTitle')} hint={t('assets.import.emptyHint')} />}
      />
    </>
  );
}

const RENDERERS: Record<ReportTab, () => ReactElement> = {
  register: RegisterReport,
  forecast: ForecastReport,
  disposals: DisposalsReport,
  acquisitions: AcquisitionsReport,
  nbv: NbvReport,
  endOfLife: EndOfLifeReport,
  schedule: ScheduleReport,
  taxSchedule: TaxScheduleReport,
  taxAllowable: TaxAllowableReport,
  anhang: AnhangReport,
  insurance: InsuranceReport,
  import: ImportPanel,
};

export function AssetReports() {
  const t = useT();
  const workspaceId = useWorkspaceId();
  // STOP 3 (1): the register's import icon lands here on `?tab=import`.
  const [params] = useSearchParams();
  const [chosen, setTab] = useState<ReportTab | null>(() => TABS.find((name) => name === params.get('tab')) ?? null);
  // D241: an optional report's tab exists only while its setting is on (each off by default).
  const gates: Record<GatedTab, boolean> = {
    taxSchedule: useSettingOn('assets.tax_schedule_report'),
    taxAllowable: useSettingOn('assets.tax_allowable_report'),
    anhang: useSettingOn('assets.anhang_report'),
    insurance: useSettingOn('assets.insurance_list'),
  };

  const visible = TABS.filter((name) => !(name in gates) || gates[name as GatedTab]);
  const tab = useLandingTab('asset-reports', visible, chosen);

  if (workspaceId === null) return <NoWorkspaceState body={t('assets.reports.noWorkspace')} />;

  // The panel loads its report ONLY while selected: an inactive panel renders nothing, so its
  // useReport never mounts and the six reads are not fired at once. Switching mounts the new report.
  const tabs = visible.map((name) => {
    const Active = RENDERERS[name];
    return { id: name, label: t(`assets.reports.tab.${name}`), panel: name === tab ? <Active /> : null };
  });

  return (
    <div className="fa fa-reports">
      <SurfaceHeader
        title={t('assets.reports.title')}
        actions={<TableGear />}
        help={
          <>
            <SurfaceHelp surface="FixedAssets" />
            <PageExplain of="assetReports" />
          </>
        }
      />
      <Tabs tabs={tabs} activeId={tab} onChange={(id) => setTab(id as ReportTab)} label={t('assets.reports.title')} />
    </div>
  );
}

export default AssetReports;
