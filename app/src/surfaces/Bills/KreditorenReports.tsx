/**
 * D237 (US-A17.23 to US-A17.25): the Kreditoren reports, the Auswertungen tab of Kreditoren. Four reads,
 * one at a time behind a `Segmented` (two to five siblings, DESIGN.md "One of N"):
 *
 *  - Fälligkeit (`vendor_aging`): each supplier's open bills in the aging buckets, base currency.
 *  - Ausgaben (`vendor_spend`, from and to): net and gross per supplier, credits subtracted.
 *  - Offene Posten (`vendor_statement`, a supplier and a Stichtag): for a Saldobestätigung.
 *  - Vorsteuer (`vendor_vorsteuer`, from and to): per supplier and code, as A07 files it.
 *
 * Every figure is the engine's, printed with tabular figures in a right-aligned money column. Fälligkeit and
 * Ausgaben sort and filter (the shared list, D311): their total is the sum of the rows shown, which unfiltered
 * is the engine's own total. The Offene Posten and the Vorsteuer keep their order and the engine's totals.
 */
import { useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT, formatDate, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../components/DataTable';
import { SignedAmount } from '../../components/SignedAmount';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Segmented } from '../../components/Segmented';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { EmptyState, ErrorBanner } from '../../components/states';
import { todayIso } from './model';
import {
  bucketLabel,
  parseAging,
  parseSpend,
  parseStatement,
  parseVorsteuer,
  type AgingRow,
  type SpendRow,
  type StatementItem,
  type VorsteuerRow,
} from './kreditorenModel';
import { kreditorenErrorMessage } from './kreditorenErrors';
import { useLookups } from './useLookups';

export const REPORTS = ['aging', 'spend', 'statement', 'vorsteuer'] as const;
export type Report = (typeof REPORTS)[number];

function yearStart(): string {
  return `${todayIso().slice(0, 4)}-01-01`;
}

/** An empty list that stays the same object between renders. */
const NONE: never[] = [];

/**
 * A money column in the book currency. A zero stands as an empty cell, so the figures stand out; the empty
 * element keeps a column of zeros (a bucket nobody is in) where it is.
 */
function moneyColumn<Row>(key: string, header: string, currency: string, minorOf: (row: Row) => number): TableColumn<Row> {
  return {
    key,
    header,
    kind: 'amount',
    total: true,
    value: (r) => ({ minor: minorOf(r), currency }),
    render: (r) => (minorOf(r) === 0 ? <span /> : <SignedAmount minor={minorOf(r)} currency={currency} plus={false} spaced />),
  };
}

/** The list's totals, with a total of zero left empty like the cells above it. */
function blankZeros<Row>(footer: DataTableFooterCell[] | undefined, rows: readonly Row[], columns: readonly TableColumn<Row>[]): DataTableFooterCell[] | undefined {
  return footer?.map((cell) => {
    const value = columns.find((c) => c.key === cell.key && c.total === true)?.value;
    if (value === undefined) return cell;
    const sum = rows.reduce((n, r) => n + (value(r) as { minor: number }).minor, 0);
    return sum === 0 ? { ...cell, content: '' } : cell;
  });
}

/** One read, keyed by its question: the newest question's answer lands, an older one is dropped. */
function useRead<T>(action: string, input: Record<string, unknown> | null, parse: (body: unknown) => T | null) {
  const client = useClient();
  const asked = input === null ? null : JSON.stringify(input);
  const [state, setState] = useState<{ asked: string; data: T | null; error: Err | null } | null>(null);
  useEffect(() => {
    if (asked === null) return undefined;
    let live = true;
    void client.call(action, JSON.parse(asked) as Record<string, unknown>).then((response) => {
      if (!live) return;
      if (isErr(response.body)) setState({ asked, data: null, error: response.body });
      else setState({ asked, data: parse(response.body), error: null });
    });
    return () => {
      live = false;
    };
    // `parse` is a module-level function per call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, action, asked]);
  const current = state !== null && state.asked === asked ? state : null;
  return { data: current?.data ?? null, error: current?.error ?? null, loading: asked !== null && current === null };
}

export function KreditorenReports({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const [report, setReport] = useState<Report>('aging');
  const [from, setFrom] = useState(yearStart());
  const [to, setTo] = useState(todayIso());
  const [vendorId, setVendorId] = useState('');
  const [asOf, setAsOf] = useState(todayIso());
  /** The period hides every row: the way back is the whole year to today. */
  const widen = () => {
    setFrom(yearStart());
    setTo(todayIso());
  };
  const { lookups } = useLookups(workspaceId);

  return (
    <div className="bills-subview bills-reports">
      <div className="bills-subview-bar">
        <Segmented
          options={REPORTS.map((r) => ({ value: r, label: t(`bills.reports.${r}`) }))}
          value={report}
          onChange={setReport}
          label={t('bills.reports.label')}
        />
        {(report === 'spend' || report === 'vorsteuer') && (
          <>
            <Field label={t('bills.reports.from')} id="kr-rep-from" size="date">
              <DateField value={from || null} onChange={(iso) => setFrom(iso ?? '')} />
            </Field>
            <Field label={t('bills.reports.to')} id="kr-rep-to" size="date">
              <DateField value={to || null} onChange={(iso) => setTo(iso ?? '')} />
            </Field>
          </>
        )}
        {(report === 'aging' || report === 'statement') && (
          <>
            {report === 'statement' && <Field label={t('bills.vendor')}>
              <Select
                value={vendorId}
                onChange={setVendorId}
                id="kr-rep-vendor"
                placeholder={t('bills.chooseVendor')}
                options={lookups.vendors.map((v) => ({ value: v.id, label: v.name }))}
                ariaLabel={t('bills.vendor')}
              />
            </Field>}
            <Field label={t('bills.reports.asOf')} id="kr-rep-asof" size="date">
              <DateField value={asOf || null} max={todayIso()} onChange={(iso) => setAsOf(iso ?? '')} />
            </Field>
          </>
        )}
      </div>
      {report === 'aging' && <Aging workspaceId={workspaceId} asOf={asOf} />}
      {report === 'spend' && <Spend workspaceId={workspaceId} from={from} to={to} onWiden={widen} />}
      {report === 'statement' && <Statement workspaceId={workspaceId} vendorId={vendorId} asOf={asOf} />}
      {report === 'vorsteuer' && <Vorsteuer workspaceId={workspaceId} from={from} to={to} onWiden={widen} />}
    </div>
  );
}

function ReportError({ error }: { error: Err }) {
  const t = useT();
  return <ErrorBanner error={error} message={kreditorenErrorMessage(t, error)} />;
}

function Aging({ workspaceId, asOf }: { workspaceId: string; asOf: string }) {
  const t = useT();
  const { data, error, loading } = useRead('vendor_aging', { workspaceId, ...(asOf === '' || asOf === todayIso() ? {} : { asOf }) }, parseAging);
  const ccy = data?.baseCurrency ?? 'CHF';
  const bucketKeys = data?.bucketKeys;
  // A bill stands in one column, so most cells hold nothing, a total too.
  const columns = useMemo<TableColumn<AgingRow>[]>(
    () => [
      { key: 'vendor', header: t('bills.vendor'), name: true, value: (r) => r.vendorName ?? t('bills.unknownVendor') },
      moneyColumn<AgingRow>('notDue', t('bills.aging.notDue'), ccy, (r) => r.notDueMinor),
      ...(bucketKeys ?? []).map((key) => {
        const label = bucketLabel(key);
        return moneyColumn<AgingRow>(`b:${key}`, t(label.key, label.params), ccy, (r) => r.buckets[key] ?? 0);
      }),
      moneyColumn<AgingRow>('total', t('bills.reports.total'), ccy, (r) => r.totalMinor),
    ],
    [t, ccy, bucketKeys],
  );
  // The engine's order: the largest total first.
  const list = useTableList<AgingRow>({ id: 'kreditoren-aging', columns, rows: data?.vendors ?? NONE, rowKey: (r) => r.vendorId, loads: 'all', defaultSort: { key: 'total', dir: 'desc' } });
  if (error !== null) return <ReportError error={error} />;
  // The credits, the money on account and a rate move account 2000 and no bill: named only when there are some.
  const steps = data?.toLedger ?? null;
  const between = steps === null ? [] : ([
    ['openCredit', -steps.openCreditMinor],
    ['notOnDay', -steps.notOnDayMinor],
    ['onAccount', -steps.onAccountMinor],
    ['settlementDifference', steps.settlementDifferenceMinor],
    ['revaluation', steps.revaluationMinor],
  ] as const).filter(([, minor]) => minor !== 0);
  const way = between.length === 0 ? null : steps;
  return (
    <>
    <DataTable
      list={list}
      caption={t('bills.reports.aging')}
      loading={loading}
      skeletonRows={3}
      footer={blankZeros(list.footer, list.rows, columns)}
      emptyState={<EmptyState title={t('bills.reports.nothingOpen')} action={{ label: t('bills.new'), to: '/bills?new=1' }} />}
    />
    {way !== null && (
      <dl className="bills-way" aria-label={t('bills.reports.toLedger')}>
        {([['bills', data?.totalMinor ?? 0], ...between, ['ledger', way.payablesBalanceMinor]] as const).map(([key, minor]) => (
          <div key={key} className={key === 'ledger' ? 'bills-way-sum' : undefined}>
            <dt>{t(`bills.reports.way.${key}`)}</dt>
            <dd className="t-money">{formatMoney(minor, ccy)}</dd>
          </div>
        ))}
      </dl>
    )}
    </>
  );
}

function Spend({ workspaceId, from, to, onWiden }: { workspaceId: string; from: string; to: string; onWiden: () => void }) {
  const t = useT();
  const { data, error, loading } = useRead('vendor_spend', from === '' || to === '' ? null : { workspaceId, from, to }, parseSpend);
  const ccy = data?.baseCurrency ?? 'CHF';
  const columns = useMemo<TableColumn<SpendRow>[]>(
    () => [
      { key: 'vendor', header: t('bills.vendor'), name: true, value: (r) => r.vendorName ?? t('bills.unknownVendor') },
      { key: 'net', header: t('bills.net'), kind: 'amount', total: true, value: (r) => ({ minor: r.netMinor, currency: ccy }) },
      { key: 'gross', header: t('bills.gross'), kind: 'amount', value: (r) => ({ minor: r.grossMinor, currency: ccy }) },
    ],
    [t, ccy],
  );
  // The engine's order: the largest net first.
  const list = useTableList<SpendRow>({ id: 'kreditoren-spend', columns, rows: data?.vendors ?? NONE, rowKey: (r) => r.vendorId, loads: 'all', defaultSort: { key: 'net', dir: 'desc' } });
  if (error !== null) return <ReportError error={error} />;
  return (
    <DataTable
      list={list}
      caption={t('bills.reports.spend')}
      loading={loading}
      skeletonRows={3}
      emptyState={<EmptyState title={t('bills.reports.nothingInPeriod')} filtered={{ onClear: onWiden }} />}
    />
  );
}

function Statement({ workspaceId, vendorId, asOf }: { workspaceId: string; vendorId: string; asOf: string }) {
  const t = useT();
  const { data, error, loading } = useRead('vendor_statement', vendorId === '' || asOf === '' ? null : { workspaceId, vendorId, asOf }, parseStatement);
  if (vendorId === '') {
    // The way forward is the vendor picker above: the action opens it.
    return (
      <EmptyState
        title={t('bills.reports.chooseVendor')}
        action={{ label: t('bills.chooseVendor'), onClick: () => document.getElementById('kr-rep-vendor')?.click() }}
      />
    );
  }
  if (error !== null) return <ReportError error={error} />;
  const columns: DataTableColumn<StatementItem>[] = [
    { key: 'date', header: t('bills.column.billDate'), render: (r) => <span className="bills-nowrap">{formatDate(r.date)}</span> },
    { key: 'kind', header: t('bills.reports.kind'), render: (r) => t(`bills.reports.kinds.${r.kind}`) },
    { key: 'reference', name: true, header: t('bills.column.reference'), render: (r) => r.reference ?? '' },
    { key: 'due', header: t('bills.dueDate'), render: (r) => (r.dueDate === null ? '' : <span className="bills-nowrap">{formatDate(r.dueDate)}</span>) },
    { key: 'gross', header: t('bills.column.gross'), numeric: true, render: (r) => formatMoney(r.grossMinor, r.currency) },
    { key: 'open', header: t('bills.column.open'), numeric: true, render: (r) => formatMoney(r.openMinor, r.currency) },
  ];
  const balances = Object.entries(data?.balanceByCurrency ?? {});
  return (
    <>
      <DataTable
        columns={columns}
        rows={data?.items ?? []}
        rowKey={(r) => `${r.kind}:${r.id}`}
        caption={t('bills.reports.statement')}
        loading={loading}
        skeletonRows={3}
        emptyState={<EmptyState title={t('bills.reports.nothingOpen')} action={{ label: t('bills.new'), to: '/bills?new=1' }} />}
      />
      {balances.length + (data?.prepayments.length ?? 0) > 0 && (
        <dl className="bills-aging" aria-label={t('bills.reports.balance')}>
          {balances.map(([currency, minor]) => (
            <div key={currency} className="bills-aging-band">
              <dt>{t('bills.reports.balanceIn', { currency, date: formatDate(data?.asOf ?? asOf) })}</dt>
              <dd className="t-money">{formatMoney(minor, currency)}</dd>
            </div>
          ))}
          {(data?.prepayments ?? []).map((p) => (
            <div key={p.id} className="bills-aging-band">
              <dt>{t('bills.reports.prepaid', { date: formatDate(p.date) })}</dt>
              <dd className="t-money">{formatMoney(p.openMinor, p.currency)}</dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

interface VorsteuerLine {
  id: string;
  vendorName: string | null;
  taxCode: string;
  baseMinor: number;
  taxMinor: number;
}

function Vorsteuer({ workspaceId, from, to, onWiden }: { workspaceId: string; from: string; to: string; onWiden: () => void }) {
  const t = useT();
  const { lookups } = useLookups(workspaceId);
  const { data, error, loading } = useRead('vendor_vorsteuer', from === '' || to === '' ? null : { workspaceId, from, to }, parseVorsteuer);
  if (error !== null) return <ReportError error={error} />;
  const ccy = lookups.baseCurrency;
  // One line per supplier and code, exactly the engine's pairs; the supplier names its first line only.
  const lines: VorsteuerLine[] = (data?.vendors ?? []).flatMap((v: VorsteuerRow) =>
    v.codes.map((c, index) => ({ id: `${v.vendorId}:${c.taxCode}`, vendorName: index === 0 ? v.vendorName : null, ...c })),
  );
  const columns: DataTableColumn<VorsteuerLine>[] = [
    { key: 'vendor', header: t('bills.vendor'), render: (r) => r.vendorName ?? '' },
    { key: 'code', header: t('bills.vatCode'), render: (r) => r.taxCode },
    { key: 'base', header: t('bills.reports.base'), numeric: true, render: (r) => formatMoney(r.baseMinor, ccy) },
    { key: 'tax', header: t('bills.reports.tax'), numeric: true, render: (r) => formatMoney(r.taxMinor, ccy) },
  ];
  return (
    <DataTable
      columns={columns}
      rows={lines}
      rowKey={(r) => r.id}
      caption={t('bills.reports.vorsteuer')}
      loading={loading}
      skeletonRows={3}
      footer={data === null ? undefined : [
        { key: 'vendor', content: t('bills.reports.total') },
        { key: 'tax', content: formatMoney(data.taxMinor, ccy) },
      ]}
      emptyState={<EmptyState title={t('bills.reports.nothingInPeriod')} filtered={{ onClear: onWiden }} />}
    />
  );
}
