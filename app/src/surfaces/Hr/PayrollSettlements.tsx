/**
 * Q01 (D242), Abrechnungen: the payroll settlements on the Lohn tab. Layout A: the list of posted settlements (insurer
 * bills and final statements, Quellensteuer, refunds) with a row detail, and one `+` that opens the form. The form
 * previews first (the engine's legs, nothing written, P8), then Buchen confirms. The kinds behind a setting
 * (`payroll.qst_settlement`, `payroll.refunds`) appear only while it is on; the engine is the real gate.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useJustAdded, useTableList, type TableColumn } from '../../components/TableList';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { DateField } from '../../components/DateField';
import { Modal } from '../../components/Modal';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { EmptyState, ErrorBanner, refusalText } from '../../components/states';
import { bookToday } from '../../lib/bookDay';
import { entryHref } from '../../lib/addresses';

const newKey = () => crypto.randomUUID();

const INSURERS = ['ak', 'fak', 'uvg', 'uvgz', 'bvg', 'ktg'] as const;
type Kind = 'insurer_bill' | 'insurer_final' | 'qst_remittance' | 'qst_correction' | 'eo_refund' | 'kae_refund';

/** The amount fields each kind asks for, in the order shown; the first is required. */
const AMOUNTS: Record<Kind, readonly string[]> = {
  insurer_bill: ['contributionsMinor', 'allowancesMinor', 'adminCostMinor'],
  insurer_final: ['finalTotalMinor', 'akontoBilledMinor', 'adminCostMinor'],
  qst_remittance: ['taxMinor', 'commissionMinor'],
  qst_correction: ['amountMinor'],
  eo_refund: ['amountMinor'],
  kae_refund: ['amountMinor'],
};

interface Settlement {
  id: string;
  kind: string;
  insurer: string | null;
  period: string | null;
  entryDate: string;
  postedEntryId: string;
}

interface Leg {
  accountNumber: string;
  debitMinor: number;
  creditMinor: number;
}

/** CHF typed with an optional point and up to two decimals, to Rappen; null when not a figure. */
export function chfToRappen(text: string): number | null {
  const s = text.trim().replace(/['\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

const today = () => bookToday();
const settlementKey = (r: Settlement): string => r.id;

export function PayrollSettlements() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canRead = useCan('read_books');
  const canPost = useCan('post');

  const [rows, setRows] = useState<Settlement[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);
  const [open, setOpen] = useState<Settlement | null>(null);
  const [qstOn, setQstOn] = useState(false);
  const [refundsOn, setRefundsOn] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [kind, setKind] = useState<Kind>('insurer_bill');
  const [insurer, setInsurer] = useState<string>('ak');
  const [direction, setDirection] = useState<'payable' | 'refund'>('payable');
  const [period, setPeriod] = useState('');
  const [entryDate, setEntryDate] = useState(today());
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [legs, setLegs] = useState<Leg[] | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per previewed figure set: Buchen confirms under the preview's key, so a second click replays.
  const [opKey, setOpKey] = useState(newKey());

  const columns = useMemo<TableColumn<Settlement>[]>(
    () => [
      { key: 'date', header: t('settle.col.date'), kind: 'date', name: true, value: (r) => r.entryDate, render: (r) => (r.entryDate === '' ? '' : formatCalendar(r.entryDate)) },
      { key: 'kind', header: t('settle.col.kind'), kind: 'category', value: (r) => t(`settle.kind.${r.kind}`) },
      { key: 'insurer', header: t('settle.col.insurer'), kind: 'category', name: true, value: (r) => (r.insurer === null ? null : t(`payroll.reports.insurer.${r.insurer}`)) },
      { key: 'period', header: t('settle.col.period'), value: (r) => r.period },
    ],
    [t],
  );
  const list = useTableList<Settlement>({
    id: 'hr-settlements',
    headId: `hr-settlements.${workspaceId ?? ''}`,
    name: t('settle.title'),
    columns,
    rows,
    rowKey: settlementKey,
    loads: 'all',
    defaultSort: { key: 'date', dir: 'desc' },
  });
  // The settlement just booked is seen, whatever the heads filter.
  const added = useJustAdded(list);

  const load = useCallback(async () => {
    if (workspaceId === null) { setLoading(false); return; }
    setLoading(true);
    setFailed(null);
    const res = await client.call('list_payroll_settlements', { workspaceId });
    if (isErr(res.body)) { setFailed(res.body); setLoading(false); return; }
    const list = (res.body as Record<string, unknown>).settlements;
    setRows(
      (Array.isArray(list) ? list : []).map((x) => {
        const r = x as Record<string, unknown>;
        return {
          id: String(r.id),
          kind: String(r.kind ?? ''),
          insurer: typeof r.insurer === 'string' ? r.insurer : null,
          period: typeof r.period === 'string' ? r.period : null,
          entryDate: String(r.entryDate ?? ''),
          postedEntryId: String(r.postedEntryId ?? ''),
        };
      }),
    );
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (workspaceId === null || !canRead) return undefined;
    let live = true;
    for (const [key, set] of [['payroll.qst_settlement', setQstOn], ['payroll.refunds', setRefundsOn]] as const) {
      void client.call('settings_get', { workspaceId, key }).then(({ body }) => {
        if (live) set(!isErr(body) && (body as { setting?: { value?: unknown } }).setting?.value === 'on');
      });
    }
    return () => { live = false; };
  }, [client, workspaceId, canRead]);

  const kinds = useMemo(() => {
    const list: Kind[] = ['insurer_bill', 'insurer_final'];
    if (qstOn) list.push('qst_remittance', 'qst_correction');
    if (refundsOn) list.push('eo_refund', 'kae_refund');
    return list.map((k) => ({ value: k, label: t(`settle.kind.${k}`) }));
  }, [qstOn, refundsOn, t]);

  const input = useMemo(() => {
    const out: Record<string, unknown> = { kind, entryDate };
    if (kind === 'insurer_bill' || kind === 'insurer_final') out.insurer = insurer;
    if (kind === 'qst_correction') out.direction = direction;
    if (period.trim() !== '') out.period = period.trim();
    for (const f of AMOUNTS[kind]) {
      const text = amounts[f] ?? '';
      if (text.trim() === '') continue;
      const r = chfToRappen(text);
      if (r === null) return null;
      out[f] = r;
    }
    return (AMOUNTS[kind][0] as string) in out ? out : null;
  }, [kind, insurer, direction, period, entryDate, amounts]);

  const reset = () => {
    setLegs(null);
    setError(null);
    setOpKey(newKey());
  };

  const preview = useCallback(async () => {
    if (workspaceId === null || input === null) return;
    setError(null);
    setBusy(true);
    const res = await client.call('payroll_settlement_post', { workspaceId, ...input, idempotencyKey: opKey });
    setBusy(false);
    if (isErr(res.body)) { setError(res.body); return; }
    const p = (res.body as Record<string, unknown>).preview as Record<string, unknown> | undefined;
    const list = Array.isArray(p?.lines) ? (p?.lines as Record<string, unknown>[]) : [];
    setLegs(list.map((l) => ({ accountNumber: String(l.accountNumber ?? ''), debitMinor: Number(l.debitMinor ?? 0), creditMinor: Number(l.creditMinor ?? 0) })));
  }, [client, workspaceId, input, opKey]);

  const book = useCallback(async () => {
    if (workspaceId === null || input === null) return;
    setError(null);
    setBusy(true);
    const res = await client.call('payroll_settlement_post', { workspaceId, ...input, confirm: true, idempotencyKey: opKey });
    setBusy(false);
    if (isErr(res.body)) { setError(res.body); return; }
    setFormOpen(false);
    setAmounts({});
    reset();
    added(String((res.body as Record<string, unknown>).payrollSettlementId ?? ''));
    await load();
  }, [client, workspaceId, input, opKey, load, added]);

  const legColumns: DataTableColumn<Leg & { i: number }>[] = [
    { key: 'account', header: t('settle.col.account'), rowHeader: true, render: (l) => l.accountNumber },
    { key: 'debit', header: t('settle.col.debit'), numeric: true, render: (l) => (l.debitMinor > 0 ? formatMoney(l.debitMinor, 'CHF') : '') },
    { key: 'credit', header: t('settle.col.credit'), numeric: true, render: (l) => (l.creditMinor > 0 ? formatMoney(l.creditMinor, 'CHF') : '') },
  ];

  return (
    <section className="payroll-card" aria-labelledby="settle-h">
      <div className="payroll-card-head">
        <h2 id="settle-h">{t('settle.title')}</h2>
        {canPost && <IconButton icon="add" small context={t('settle.new')} onClick={() => { reset(); setFormOpen(true); }} />}
      </div>
      {failed !== null ? (
        <ErrorBanner context="read" error={failed} message={t('settle.loadFailed')} onRetry={() => void load()} />
      ) : (
        <DataTable
          list={list}
          loading={loading}
          caption={t('settle.title')}
          onRowClick={(r) => setOpen(r)}
          rowLabel={(r) => `${t(`settle.kind.${r.kind}`)} ${r.entryDate}`}
          isRowCurrent={(r) => open?.id === r.id}
          skeletonRows={2}
          emptyState={<EmptyState title={t('settle.empty')} action={canPost ? { label: t('settle.new'), onClick: () => { reset(); setFormOpen(true); } } : undefined} />}
        />
      )}
      <DetailDrawer open={open !== null} onClose={() => setOpen(null)} title={open === null ? '' : t(`settle.kind.${open.kind}`)} closeLabel={t('settle.close')}>
        {open !== null && (
          <dl className="payroll-recon">
            <div><dt>{t('settle.col.date')}</dt><dd>{formatCalendar(open.entryDate)}</dd></div>
            {open.insurer !== null && <div><dt>{t('settle.col.insurer')}</dt><dd>{t(`payroll.reports.insurer.${open.insurer}`)}</dd></div>}
            {open.period !== null && <div><dt>{t('settle.col.period')}</dt><dd>{open.period}</dd></div>}
            <div><dt>{t('settle.entry')}</dt><dd><a href={entryHref(open.postedEntryId)}>{open.postedEntryId}</a></dd></div>
          </dl>
        )}
      </DetailDrawer>
      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={t('settle.new')}
        closeLabel={t('settle.close')}
        footer={
          <>
            <button type="button" className="btn btn--secondary" disabled={busy || input === null} onClick={() => void preview()}>
              {t('settle.preview')}
            </button>
            <button type="button" className="btn btn--accent" data-money-commit="payroll_settlement_post" disabled={busy || input === null || legs === null} onClick={() => void book()}>
              {t('settle.book')}
            </button>
          </>
        }
      >
        <div className="form-stack">
          {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'settle.err' })} />}
          <Field label={t('settle.col.kind')}>
            <Select value={kind} onChange={(v) => { setKind(v as Kind); setAmounts({}); reset(); }} options={kinds} ariaLabel={t('settle.col.kind')} />
          </Field>
          {(kind === 'insurer_bill' || kind === 'insurer_final') && (
            <Field label={t('settle.col.insurer')}>
              <Select value={insurer} onChange={(v) => { setInsurer(v); reset(); }} options={INSURERS.map((i) => ({ value: i, label: t(`payroll.reports.insurer.${i}`) }))} ariaLabel={t('settle.col.insurer')} />
            </Field>
          )}
          {kind === 'qst_correction' && (
            <Field label={t('settle.direction')}>
              <Select value={direction} onChange={(v) => { setDirection(v as 'payable' | 'refund'); reset(); }} options={[{ value: 'payable', label: t('settle.payable') }, { value: 'refund', label: t('settle.refund') }]} ariaLabel={t('settle.direction')} />
            </Field>
          )}
          <Field label={t('settle.col.date')}>
            <DateField draft value={entryDate === '' ? null : entryDate} onChange={(v) => { setEntryDate(v ?? ''); reset(); }} ariaLabel={t('settle.col.date')} />
          </Field>
          <Field label={t('settle.col.period')}>
            <input className="field" value={period} onChange={(e) => { setPeriod(e.target.value); reset(); }} aria-label={t('settle.col.period')} />
          </Field>
          {AMOUNTS[kind].map((f) => (
            <Field key={f} label={t(`settle.amount.${f}`)}>
              <input className="field t-num" inputMode="decimal" value={amounts[f] ?? ''} onChange={(e) => { setAmounts((a) => ({ ...a, [f]: e.target.value })); reset(); }} aria-label={t(`settle.amount.${f}`)} />
            </Field>
          ))}
          {legs !== null && (
            <>
              <DataTable columns={legColumns} rows={legs.map((l, i) => ({ ...l, i }))} rowKey={(l) => String(l.i)} caption={t('settle.legs')} />
              <ConsequenceLine verb="payroll_settlement_post" />
            </>
          )}
        </div>
      </Modal>
    </section>
  );
}

export default PayrollSettlements;
