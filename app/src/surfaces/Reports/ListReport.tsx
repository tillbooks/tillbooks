/**
 * An own list on the page (F01): the rows of its source with the columns it was saved with. The head sorts and filters
 * what is on show; the saved report keeps its columns, never a figure. All columns of the source are read once, so
 * switching one on or off needs no second read.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useI18n, useT, formatDate, formatMoney } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter/useHeaderFilter';
import type { HeaderKind, HeaderValue } from '../../lib/headerQuery';
import { EmptyState } from '../../components/states';
import { Amount, figure } from './parts';
import { named, type ListSource, type SavedReport, type SourceColumn } from './saved';

/** The most rows the page reads; a longer list says so at its foot, and its file still holds every row. */
const ROWS = 5000;

type Row = Record<string, unknown> & { rowIndex: number };

const KIND: Readonly<Record<string, HeaderKind>> = { money: 'amount', number: 'number', date: 'date', bool: 'category', select: 'category', multiselect: 'category' };

export interface ListReportProps {
  report: SavedReport;
  source: ListSource;
  /** The workspace's currency, for a money column whose rows name none. */
  currency: string;
  phone: boolean;
}

export function ListReport({ report, source, currency, phone }: ListReportProps) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [read, setRead] = useState<{ rows: Row[]; total: number } | null>(null);
  const [error, setError] = useState<Err | null>(null);

  const every = useMemo(() => source.columns.map((c) => c.key), [source.columns]);
  const filters = JSON.stringify(report.filters);
  const load = useCallback(async () => {
    setError(null);
    const response = await client.call('reports_preview', { workspaceId, source: source.id, columns: every, filters: JSON.parse(filters) as unknown[], limit: ROWS });
    if (isErr(response.body)) {
      setRead(null);
      setError(response.body);
      return;
    }
    const body = response.body as { rows?: Record<string, unknown>[]; rowCount?: number };
    const rows = (body.rows ?? []).map((row, rowIndex) => ({ ...row, rowIndex }));
    setRead({ rows, total: body.rowCount ?? rows.length });
  }, [client, workspaceId, source.id, every, filters]);
  useEffect(() => {
    void load();
  }, [load]);

  const chosen = useMemo(() => {
    const own = report.columns.map((key) => source.columns.find((c) => c.key === key)).filter((c): c is SourceColumn => c !== undefined);
    if (!phone) return own;
    // A phone shows what the list is about and its dates and amounts; the file keeps every column.
    return own.filter((c, index) => index === 0 || c.type === 'money' || c.type === 'date').slice(0, 3);
  }, [report.columns, source.columns, phone]);

  const currencyOf = useCallback((row: Row): string => (typeof row.currency === 'string' && row.currency !== '' ? row.currency : currency), [currency]);

  // The page's head names one currency; a list with another one names it at every amount.
  const foreign = (read?.rows ?? NONE).some((row) => currencyOf(row) !== currency);
  const money = (minor: number, code: string): string => (foreign ? formatMoney(minor, code) : figure(minor, code));

  const textOf = useCallback(
    (column: SourceColumn, value: unknown): string => {
      const words = typeof value === 'string' ? WORDS[`${source.id}.${column.key}`] : undefined;
      if (words === undefined) return cellText(value, t);
      const key = `${words}.${value as string}`;
      const said = t(key);
      return said === key ? (value as string) : said;
    },
    [source.id, t],
  );

  const headColumns = useMemo<HeaderColumn<Row>[]>(
    () =>
      chosen.map((c) => ({
        key: c.key,
        label: named(c.labelI18n, c.key, locale),
        kind: KIND[c.type] ?? 'text',
        ...(c.type === 'money' || c.type === 'number' ? { align: 'end' as const } : {}),
        value: (row: Row): HeaderValue => {
          const value = row[c.key];
          if (value === null || value === undefined || value === '') return null;
          if (c.type === 'money') return typeof value === 'number' ? { minor: value, currency: currencyOf(row) } : null;
          if (typeof value === 'number') return value;
          return textOf(c, value);
        },
      })),
    [chosen, locale, currencyOf, textOf],
  );
  const { rows, view } = useHeaderFilter(read?.rows ?? NONE, headColumns, { id: `reports.list.${report.id}` });

  // One currency is a sum, two are none. A list cut at the limit has no sum either: it would be a part read as a whole.
  const complete = read !== null && read.total === read.rows.length;
  // A price per piece is no amount to add up.
  const sumColumn = chosen.find((c) => c.type === 'money' && !/price|cost|rate/i.test(c.key));
  const oneCurrency = new Set(rows.map(currencyOf)).size <= 1;
  const sum = sumColumn === undefined || !complete || !oneCurrency ? null : rows.reduce((total, row) => total + (typeof row[sumColumn.key] === 'number' ? (row[sumColumn.key] as number) : 0), 0);

  const columns: DataTableColumn<Row>[] = chosen.map((c, index) => ({
    key: c.key,
    header: named(c.labelI18n, c.key, locale),
    ...(c.type === 'money' || c.type === 'number' ? { numeric: true } : {}),
    ...(index === 0 ? { fill: phone ? '9ch' : true } : {}),
    render: (row) => {
      const value = row[c.key];
      if (value === null || value === undefined || value === '') return '–';
      if (c.type === 'money' && typeof value === 'number') return <Amount text={money(value, currencyOf(row))} />;
      if (c.type === 'date' && typeof value === 'string') return formatDate(value);
      return textOf(c, value);
    },
  }));
  const count = !complete && read !== null ? t('reports.list.cut', { n: rows.length, total: read.total }) : t(rows.length === 1 ? 'reports.list.countOne' : 'reports.list.count', { n: rows.length });
  const footer: DataTableFooterCell[] = chosen.map((c, index) => ({
    key: c.key,
    content: index === 0 ? count : c.key === sumColumn?.key && sum !== null ? <Amount text={money(sum, rows[0] === undefined ? currency : currencyOf(rows[0]))} /> : null,
  }));

  return (
    <div className="rp-card rp-list">
    <DataTable
      columns={columns}
      rows={rows}
      rowKey={(row) => String(row.rowIndex)}
      caption={report.name}
      loading={read === null && error === null}
      error={error ?? undefined}
      onRetry={() => void load()}
      headerFilter={view}
      tableId={`reports.list.${report.id}`}
      footer={rows.length > 0 ? footer : undefined}
      emptyState={read !== null && read.rows.length > 0 ? <EmptyState filtered={{ onClear: view.clearAll }} /> : <EmptyState title={t('reports.list.empty')} action={{ label: t('reports.list.reload'), onClick: () => void load() }} />}
    />
    </div>
  );
}

const NONE: readonly Row[] = [];

/** Where the surface that owns a coded column keeps its words, so a list says «Entwurf» like the page it comes from. */
const WORDS: Readonly<Record<string, string>> = {
  'vendor_bills.status': 'bills.status',
  'sales_orders.status': 'so.status',
  'sales_orders.paymentStatus': 'so.payment',
  'retainers.status': 'retainer.status',
  'recurring_schedules.status': 'recurring.status',
  'recurring_schedules.interval': 'recurring.interval',
  'contacts.partyRole': 'contact.role',
  'contacts.kind': 'contact.kind',
};

function cellText(value: unknown, t: (key: string) => string): string {
  if (typeof value === 'boolean') return t(value ? 'reports.list.yes' : 'reports.list.no');
  if (Array.isArray(value)) return value.map((part) => cellText(part, t)).join(', ');
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}
