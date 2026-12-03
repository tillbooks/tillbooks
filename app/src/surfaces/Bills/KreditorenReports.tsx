/**
 * D237 (US-A17.23 to US-A17.25): the Kreditoren reports, the Auswertungen tab of Kreditoren. Four reads,
 * one at a time behind a `Segmented` (two to five siblings, DESIGN.md "One of N"):
 *
 *  - Fälligkeit (`vendor_aging`): each supplier's open bills in the aging buckets, base currency.
 *  - Ausgaben (`vendor_spend`, from and to): net and gross per supplier, credits subtracted.
 *  - Offene Posten (`vendor_statement`, a supplier and a Stichtag): for a Saldobestätigung.
 *  - Vorsteuer (`vendor_vorsteuer`, from and to): per supplier and code, as A07 files it.
 *
 * Every figure, the totals included, is the engine's, printed with tabular figures in a right-aligned
 * money column. Nothing is summed here.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT, formatDate, formatMoney } from '../../i18n';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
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
              <input className="field" type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
            </Field>
            <Field label={t('bills.reports.to')} id="kr-rep-to" size="date">
              <input className="field" type="date" value={to} onChange={(event) => setTo(event.target.value)} />
            </Field>
          </>
        )}
        {report === 'statement' && (
          <>
            <Field label={t('bills.vendor')}>
              <Select
                value={vendorId}
                onChange={setVendorId}
                id="kr-rep-vendor"
                placeholder={t('bills.chooseVendor')}
                options={lookups.vendors.map((v) => ({ value: v.id, label: v.name }))}
                ariaLabel={t('bills.vendor')}
              />
            </Field>
            <Field label={t('bills.reports.asOf')} id="kr-rep-asof" size="date">
              <input className="field" type="date" value={asOf} max={todayIso()} onChange={(event) => setAsOf(event.target.value)} />
            </Field>
          </>
        )}
      </div>
      {report === 'aging' && <Aging workspaceId={workspaceId} />}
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

function Aging({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const { data, error, loading } = useRead('vendor_aging', { workspaceId }, parseAging);
  if (error !== null) return <ReportError error={error} />;
  const ccy = data?.baseCurrency ?? 'CHF';
  const columns: DataTableColumn<AgingRow>[] = [
    { key: 'vendor', header: t('bills.vendor'), render: (r) => r.vendorName ?? t('bills.unknownVendor') },
    { key: 'notDue', header: t('bills.aging.notDue'), numeric: true, render: (r) => formatMoney(r.notDueMinor, ccy) },
    ...(data?.bucketKeys ?? []).map((key) => {
      const label = bucketLabel(key);
      return {
        key: `b:${key}`,
        header: t(label.key, label.params),
        numeric: true,
        render: (r: AgingRow) => formatMoney(typeof r.buckets[key] === 'number' ? r.buckets[key] : 0, ccy),
      };
    }),
    { key: 'total', header: t('bills.reports.total'), numeric: true, render: (r) => formatMoney(r.totalMinor, ccy) },
  ];
  return (
    <DataTable
      columns={columns}
      rows={data?.vendors ?? []}
      rowKey={(r) => r.vendorId}
      caption={t('bills.reports.aging')}
      loading={loading}
      skeletonRows={3}
      footer={data === null ? undefined : [
        { key: 'vendor', content: t('bills.reports.total') },
        { key: 'total', content: formatMoney(data.totalMinor, ccy) },
      ]}
      emptyState={<EmptyState title={t('bills.reports.nothingOpen')} action={{ label: t('bills.new'), to: '/bills?new=1' }} />}
    />
  );
}

function Spend({ workspaceId, from, to, onWiden }: { workspaceId: string; from: string; to: string; onWiden: () => void }) {
  const t = useT();
  const { data, error, loading } = useRead('vendor_spend', from === '' || to === '' ? null : { workspaceId, from, to }, parseSpend);
  if (error !== null) return <ReportError error={error} />;
  const ccy = data?.baseCurrency ?? 'CHF';
  const columns: DataTableColumn<SpendRow>[] = [
    { key: 'vendor', header: t('bills.vendor'), render: (r) => r.vendorName ?? t('bills.unknownVendor') },
    { key: 'net', header: t('bills.net'), numeric: true, render: (r) => formatMoney(r.netMinor, ccy) },
    { key: 'gross', header: t('bills.gross'), numeric: true, render: (r) => formatMoney(r.grossMinor, ccy) },
  ];
  return (
    <DataTable
      columns={columns}
      rows={data?.vendors ?? []}
      rowKey={(r) => r.vendorId}
      caption={t('bills.reports.spend')}
      loading={loading}
      skeletonRows={3}
      footer={data === null ? undefined : [
        { key: 'vendor', content: t('bills.reports.total') },
        { key: 'net', content: formatMoney(data.netMinor, ccy) },
      ]}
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
    { key: 'reference', header: t('bills.column.reference'), render: (r) => r.reference ?? '' },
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
      {balances.length > 0 && (
        <dl className="bills-aging" aria-label={t('bills.reports.balance')}>
          {balances.map(([currency, minor]) => (
            <div key={currency} className="bills-aging-band">
              <dt>{t('bills.reports.balanceIn', { currency, date: formatDate(data?.asOf ?? asOf) })}</dt>
              <dd className="t-money">{formatMoney(minor, currency)}</dd>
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
