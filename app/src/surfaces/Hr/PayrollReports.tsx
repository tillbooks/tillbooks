/**
 * Q05 (D242), the payroll year on the Lohn tab: lo-ye-recon (always), lo-rep-year and lo-rep-headcount (behind
 * `payroll.year_view`, off by default).
 *
 * One card. The reconciliation compares the year's booked wage with the AHV wage sum the payroll declared, entered
 * once per year (`payroll_ahv_declared_set`); status is glyph + text. With the year view on, a list of the twelve
 * months (layout A: a list with a row detail) shows postings by run kind, reversals, wage cost, people and FTE, and a
 * month opens its postings in a drawer. Everything comes from `payroll_year`; the engine computes, the card shows.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { formatCalendar, formatMonth } from '../../lib/format';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { Status } from '../../components/Status';
import { SignedAmount } from '../../components/SignedAmount';
import { EmptyState, ErrorBanner, refusalText } from '../../components/states';
import { bookThisYear } from '../../lib/bookDay';

const newKey = () => crypto.randomUUID();
const RUN_KINDS = ['regular', 'bonus', 'thirteenth', 'correction'] as const;
const chf = (rappen: number): string => formatMoney(rappen, 'CHF');
const NO_ENTRIES: MonthEntry[] = [];
const entryKey = (e: MonthEntry): string => e.wageJournalPostId;

export interface MonthEntry {
  wageJournalPostId: string;
  entryDate: string;
  runKind: string;
  reversed: boolean;
  wageCostRappen: number;
}
export interface Month {
  month: string;
  postings: Record<string, number>;
  reversed: number;
  wageCostRappen: number;
  headcount: number;
  fte: number;
  entries: MonthEntry[];
}
export interface Recon {
  bookedRappen: number;
  declaredRappen: number | null;
  differenceRappen: number | null;
  accounts: string;
}
export interface Year {
  months: Month[];
  recon: Recon;
  totalPostings: number;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function yearOf(body: unknown): Year {
  const b = (body ?? {}) as Record<string, unknown>;
  const months = (Array.isArray(b.months) ? b.months : []).map((raw) => {
    const m = raw as Record<string, unknown>;
    const postings = (m.postings ?? {}) as Record<string, unknown>;
    return {
      month: String(m.month ?? ''),
      postings: Object.fromEntries(RUN_KINDS.map((k) => [k, num(postings[k])])),
      reversed: num(m.reversed),
      wageCostRappen: num(m.wageCostRappen),
      headcount: num(m.headcount),
      fte: num(m.fte),
      entries: (Array.isArray(m.entries) ? m.entries : []).map((e) => {
        const r = e as Record<string, unknown>;
        return {
          wageJournalPostId: String(r.wageJournalPostId ?? ''),
          entryDate: String(r.entryDate ?? ''),
          runKind: String(r.runKind ?? 'regular'),
          reversed: r.reversed === true,
          wageCostRappen: num(r.wageCostRappen),
        };
      }),
    };
  });
  const r = (b.recon ?? {}) as Record<string, unknown>;
  const totals = (b.totals ?? {}) as Record<string, unknown>;
  return {
    months,
    totalPostings: num(totals.postings),
    recon: {
      bookedRappen: num(r.bookedRappen),
      declaredRappen: typeof r.declaredRappen === 'number' ? r.declaredRappen : null,
      differenceRappen: typeof r.differenceRappen === 'number' ? r.differenceRappen : null,
      accounts: String(r.accounts ?? ''),
    },
  };
}

/** `1'234.50`, `1234,5` or `1234` (CHF) to integer Rappen; null when it is not an amount. */
export function parseChf(text: string): number | null {
  const s = text.replace(/['’\s]/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

interface Check2270 {
  balanceMinor: number;
  balanced: boolean;
  empty: boolean;
  missingFinals: string[];
}

function check2270Of(body: unknown): Check2270 | null {
  const c = (body as { yearCheck?: Record<string, unknown> }).yearCheck;
  if (c === undefined || c === null) return null;
  return {
    balanceMinor: Number(c.balanceMinor ?? 0),
    balanced: c.balanced === true,
    empty: c.empty === true,
    missingFinals: Array.isArray(c.missingFinals) ? c.missingFinals.map(String) : [],
  };
}

export function PayrollReports({ onImport }: { onImport?: () => void } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canRead = useCan('hr.read');
  const canManage = useCan('hr.manage');

  const thisYear = bookThisYear();
  const [year, setYear] = useState(thisYear);
  const [yearView, setYearView] = useState(false);
  const [data, setData] = useState<Year | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);
  const [declared, setDeclared] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [open, setOpen] = useState<Month | null>(null);
  // Q05 lo-ye-2270: the 2270 row, behind `payroll.check_2270` (off by default).
  const [check2270On, setCheck2270On] = useState(false);
  const [check2270, setCheck2270] = useState<Check2270 | null>(null);
  const canBooks = useCan('read_books');

  useEffect(() => {
    if (workspaceId === null || !canRead) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'payroll.year_view' }).then(({ body }) => {
      if (live) setYearView(!isErr(body) && (body as { setting?: { value?: unknown } }).setting?.value === 'on');
    });
    void client.call('settings_get', { workspaceId, key: 'payroll.check_2270' }).then(({ body }) => {
      if (live) setCheck2270On(!isErr(body) && (body as { setting?: { value?: unknown } }).setting?.value === 'on');
    });
    return () => { live = false; };
  }, [client, workspaceId, canRead]);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    setLoading(true);
    setFailed(null);
    const res = await client.call('payroll_year', { workspaceId, year });
    if (isErr(res.body)) { setFailed(res.body); setLoading(false); return; }
    setData(yearOf(res.body));
    setLoading(false);
  }, [client, workspaceId, year]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (workspaceId === null || !check2270On || !canBooks) return undefined;
    let live = true;
    setCheck2270(null);
    void client.call('list_payroll_settlements', { workspaceId, year: String(year) }).then(({ body }) => {
      if (live && !isErr(body)) setCheck2270(check2270Of(body));
    });
    return () => { live = false; };
  }, [client, workspaceId, year, check2270On, canBooks]);

  const declare = useCallback(async () => {
    const amountRappen = parseChf(declared);
    if (workspaceId === null || amountRappen === null) return;
    setError(null);
    const res = await client.call('payroll_ahv_declared_set', { workspaceId, year, amountRappen, idempotencyKey: newKey() });
    if (isErr(res.body)) { setError(res.body); return; }
    setDeclared('');
    await load();
  }, [client, workspaceId, year, declared, load]);

  const years = useMemo(() => [thisYear + 1, thisYear, thisYear - 1, thisYear - 2, thisYear - 3].map((y) => ({ value: String(y), label: String(y) })), [thisYear]);

  const columns: DataTableColumn<Month>[] = [
    { key: 'month', header: t('payroll.reports.month'), rowHeader: true, render: (m) => formatMonth(m.month) },
    {
      key: 'runs',
      header: t('payroll.reports.runs'),
      render: (m) => {
        const parts = RUN_KINDS.filter((k) => (m.postings[k] ?? 0) > 0).map((k) => `${t(`payroll.runKind.${k}`)} ${m.postings[k]}`);
        return (
          <>
            {parts.length === 0 ? <Status kind="inactive" label={t('payroll.reports.noRun')} /> : parts.join(' · ')}
            {m.reversed > 0 && <>{' · '}<Status kind="inactive" label={t('payroll.reports.reversed', { count: String(m.reversed) })} /></>}
          </>
        );
      },
    },
    { key: 'cost', header: t('payroll.reports.cost'), numeric: true, render: (m) => chf(m.wageCostRappen) },
    { key: 'people', header: t('payroll.reports.people'), numeric: true, render: (m) => String(m.headcount) },
    { key: 'fte', header: t('payroll.reports.fte'), numeric: true, render: (m) => m.fte.toFixed(2) },
  ];

  const entryColumns = useMemo<TableColumn<MonthEntry>[]>(
    () => [
      { key: 'date', header: t('payroll.history.date'), kind: 'date', name: true, value: (e) => e.entryDate, render: (e) => formatCalendar(e.entryDate) },
      { key: 'kind', header: t('payroll.runKind.label'), kind: 'category', value: (e) => t(`payroll.runKind.${e.runKind}`) },
      {
        key: 'cost',
        header: t('payroll.reports.cost'),
        kind: 'amount',
        always: true,
        // A reversed posting costs nothing: it says so and is in no figure.
        value: (e) => (e.reversed ? null : { minor: e.wageCostRappen, currency: 'CHF' }),
        blankLabel: t('payroll.history.reversed'),
        render: (e) => (e.reversed ? <Status kind="inactive" label={t('payroll.history.reversed')} /> : <SignedAmount minor={e.wageCostRappen} currency="CHF" plus={false} spaced />),
      },
    ],
    [t],
  );
  const entryList = useTableList<MonthEntry>({
    id: 'hr-wage-month-entries',
    name: open === null ? '' : formatMonth(open.month),
    columns: entryColumns,
    rows: open?.entries ?? NO_ENTRIES,
    rowKey: entryKey,
    loads: 'all',
    // Another month is another list: its filter and sort end with it.
    remember: false,
    configurable: open !== null,
  });

  if (workspaceId === null) return null;
  const recon = data?.recon;
  const amount = parseChf(declared);

  return (
    <section className="payroll-card" aria-labelledby="payroll-reports-h">
      <div className="payroll-card-head">
        <h2 id="payroll-reports-h">{t('payroll.reports.title')}</h2>
        <Select value={String(year)} onChange={(v) => setYear(Number(v))} options={years} ariaLabel={t('payroll.reports.year')} />
      </div>
      {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'payroll.reports.err' })} />}
      {failed !== null ? (
        <ErrorBanner context="read" error={failed} message={t('payroll.reports.loadFailed')} onRetry={() => void load()} />
      ) : (
        <>
          <dl className="payroll-recon" aria-label={t('payroll.reports.recon')}>
            <div><dt>{t('payroll.reports.booked')}</dt><dd className="t-num">{recon === undefined ? '' : chf(recon.bookedRappen)}</dd></div>
            <div><dt>{t('payroll.reports.declared')}</dt><dd className="t-num">{recon?.declaredRappen == null ? '' : chf(recon.declaredRappen)}</dd></div>
            <div>
              <dt>{t('payroll.reports.difference')}</dt>
              <dd>
                {recon?.differenceRappen == null ? (
                  <Status kind="pending" label={t('payroll.reports.notDeclared')} />
                ) : recon.differenceRappen === 0 ? (
                  <Status kind="success" label={t('payroll.reports.match')} />
                ) : (
                  <Status kind="warn" label={t('payroll.reports.diff', { amount: chf(recon.differenceRappen) })} />
                )}
              </dd>
            </div>
            {check2270 !== null && (
              <div>
                <dt>{t('payroll.reports.check2270')}</dt>
                <dd>
                  {check2270.empty ? (
                    <Status kind="inactive" label={t('payroll.reports.check2270Empty')} />
                  ) : check2270.missingFinals.length > 0 ? (
                    <Status kind="pending" label={t('payroll.reports.check2270Missing', { insurers: check2270.missingFinals.map((i) => t(`payroll.reports.insurer.${i}`)).join(', ') })} />
                  ) : check2270.balanced ? (
                    <Status kind="success" label={t('payroll.reports.check2270Balanced')} />
                  ) : (
                    <Status kind="warn" label={t('payroll.reports.diff', { amount: chf(check2270.balanceMinor) })} />
                  )}
                </dd>
              </div>
            )}
          </dl>
          {canManage && (
            <div className="payroll-recon-input">
              <Field label={t('payroll.reports.declareLabel', { year: String(year) })}>
                <input className="field" inputMode="decimal" value={declared} onChange={(e) => setDeclared(e.target.value)} aria-label={t('payroll.reports.declareLabel', { year: String(year) })} />
              </Field>
              <button type="button" className="btn btn--secondary" disabled={amount === null} onClick={() => void declare()}>
                {t('payroll.reports.declare')}
              </button>
            </div>
          )}
          {yearView && (
            <DataTable
              columns={columns}
              rows={data?.months ?? []}
              rowKey={(m) => m.month}
              loading={loading}
              caption={t('payroll.reports.year')}
              onRowClick={(m) => setOpen(m)}
              rowLabel={(m) => formatMonth(m.month)}
              isRowCurrent={(m) => open?.month === m.month}
              skeletonRows={3}
            />
          )}
          {yearView && !loading && data !== null && data.totalPostings === 0 && <EmptyState title={t('payroll.reports.empty')} action={onImport !== undefined ? { label: t('payroll.import.cta'), onClick: onImport } : undefined} />}
        </>
      )}
      <DetailDrawer open={open !== null} onClose={() => setOpen(null)} title={open === null ? '' : formatMonth(open.month)} closeLabel={t('payroll.reports.close')}>
        {open !== null && (
          <DataTable
            list={entryList}
            caption={formatMonth(open.month)}
            emptyState={<EmptyState title={t('payroll.reports.noRun')} action={onImport !== undefined ? { label: t('payroll.import.cta'), onClick: () => { setOpen(null); onImport(); } } : undefined} />}
          />
        )}
      </DetailDrawer>
    </section>
  );
}

export default PayrollReports;
