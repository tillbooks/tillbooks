/**
 * Q02, Nettolöhne auszahlen: step 4 of a wage month on the Lohn page (owner pick 25.11.2026: a month opens under
 * its row, or on the right in layout C, and this is its last section). The page reads the runs once and hands
 * this section the month's run; a paid month shows its transfers, an unpaid one reads the net-pay list.
 *
 * Read the payroll program's net-pay list (CSV), see every transfer and the total, then pay: the engine
 * writes ONE pain.001 per run through A18's renderer and books Debit 2260 / Credit bank (P8: the preview
 * writes nothing). TILL transmits nothing; the file is downloaded and uploaded in the eBanking. Everything
 * here is per-person pay, so the whole card needs `hr.payroll` (decision l18); without it the card shows
 * only its title and a lock status. The engine is the real gate; this surface only pre-hides.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { ALLOW_ALL, useCan, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { ErrorBanner, refusalText } from '../../components/states';
import { FileDrop } from '../../components/FileDrop';
import { Status } from '../../components/Status';

const newKey = () => crypto.randomUUID();

interface Transfer {
  seq: number;
  employeeId: string;
  kind: string;
  creditorName: string;
  creditorIban: string;
  amountMinor: number;
}

export interface Run {
  runId: string;
  runMonth: string;
  executionDate: string;
  fileTotalMinor: number;
  totalOffsetMinor: number;
  nbOfTxs: number;
  status: string;
  transfers: Transfer[];
}

interface Preview {
  fileRef: string;
  runMonth: string;
  bankAccountId: string;
  executionDate: string;
  totalNetMinor: number;
  totalOffsetMinor: number;
  fileTotalMinor: number;
  transfers: Transfer[];
  ibanWarning: boolean;
  spesenLeftOpen: number;
}

interface BankOption {
  id: string;
  name: string;
}

export function asTransfers(list: unknown): Transfer[] {
  if (!Array.isArray(list)) return [];
  return list.map((x) => {
    const r = x as Record<string, unknown>;
    return {
      seq: Number(r.seq ?? 0),
      employeeId: String(r.employeeId ?? ''),
      kind: String(r.kind ?? 'net'),
      creditorName: String(r.creditorName ?? ''),
      creditorIban: String(r.creditorIban ?? ''),
      amountMinor: Number(r.amountMinor ?? 0),
    };
  });
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.onload = () => {
      const result = String(reader.result);
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

/** Hand the generated pain.001 to the browser as a download (a no-op where the browser has no object URLs). */
function download(filename: string, xmlBase64: string): void {
  if (typeof URL.createObjectURL !== 'function') return;
  const bytes = Uint8Array.from(atob(xmlBase64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/xml' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** One run as `list_payroll_net_pay_runs` sends it. */
export function asRun(x: unknown): Run {
  const r = x as Record<string, unknown>;
  return {
    runId: String(r.runId),
    runMonth: String(r.runMonth ?? ''),
    executionDate: String(r.executionDate ?? ''),
    fileTotalMinor: Number(r.fileTotalMinor ?? 0),
    totalOffsetMinor: Number(r.totalOffsetMinor ?? 0),
    nbOfTxs: Number(r.nbOfTxs ?? 0),
    status: String(r.status ?? 'standing'),
    transfers: asTransfers(r.transfers),
  };
}

/** Per-person pay is not asked for while the capabilities are still unknown (the gates fail open while loading). */
export function useCanPayroll(): boolean {
  const caps = useCapabilities();
  return caps.can('hr.payroll') && (caps === ALLOW_ALL || caps.whoami !== null);
}

export function PayrollNetPay({ runMonth, run, onPaid }: { runMonth: string; run: Run | null; onPaid: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const caps = useCapabilities();
  const canPayroll = useCanPayroll();
  const canPayRight = useCan('pay');
  const canPostRight = useCan('post');
  const canPay = canPayRight && canPostRight;

  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [banks, setBanks] = useState<BankOption[]>([]);
  const [bankAccountId, setBankAccountId] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [paid, setPaid] = useState<{ filename: string; xmlBase64: string } | null>(null);

  const loadBanks = useCallback(async () => {
    if (workspaceId === null || !canPayroll || run !== null) return;
    const res = await client.call('list_bank_accounts', { workspaceId });
    if (isErr(res.body)) return;
    const list = (res.body as Record<string, unknown>).bankAccounts;
    const options = (Array.isArray(list) ? list : [])
      .map((x) => x as Record<string, unknown>)
      .filter((b) => b.receiveOnly !== true && b.currency === 'CHF')
      .map((b) => ({ id: String(b.id), name: String(b.name ?? b.iban ?? b.id) }));
    setBanks(options);
    if (options[0] !== undefined) setBankAccountId((cur) => (cur === '' ? options[0]!.id : cur));
  }, [client, workspaceId, canPayroll, run]);

  useEffect(() => { void loadBanks(); }, [loadBanks]);

  const onFile = useCallback(async (file: File | undefined) => {
    if (workspaceId === null || file === undefined || bankAccountId === '') return;
    setError(null);
    setPreview(null);
    setPaid(null);
    setBusy(true);
    const up = await client.call('files_upload', { workspaceId, contentBase64: await fileToBase64(file), mime: 'text/csv', filename: file.name, title: file.name });
    if (isErr(up.body)) { setBusy(false); setError(up.body); return; }
    const fileRef = String(((up.body as Record<string, unknown>).file as Record<string, unknown>).id);
    const pv = await client.call('payroll_net_pay', { workspaceId, runMonth, bankAccountId, fileRef, idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(pv.body)) { setError(pv.body); return; }
    const body = pv.body as Record<string, unknown>;
    const p = body.preview as Record<string, unknown> | undefined;
    if (p === undefined) return;
    const warnings = Array.isArray(body.warnings) ? (body.warnings as Record<string, unknown>[]) : [];
    setPreview({
      fileRef,
      runMonth,
      bankAccountId,
      executionDate: String(p.executionDate ?? ''),
      totalNetMinor: Number(p.totalNetMinor ?? 0),
      totalOffsetMinor: Number(p.totalOffsetMinor ?? 0),
      fileTotalMinor: Number(p.fileTotalMinor ?? 0),
      transfers: asTransfers(p.transfers),
      ibanWarning: warnings.some((w) => w.code === 'iban_mismatch'),
      spesenLeftOpen: warnings.filter((w) => w.code === 'spesen_left_open').reduce((n, w) => n + (Array.isArray(w.claims) ? w.claims.length : 0), 0),
    });
  }, [client, workspaceId, runMonth, bankAccountId]);

  const pay = useCallback(async () => {
    if (workspaceId === null || preview === null) return;
    setError(null);
    setBusy(true);
    const res = await client.call('payroll_net_pay', {
      workspaceId,
      runMonth: preview.runMonth,
      bankAccountId: preview.bankAccountId,
      fileRef: preview.fileRef,
      confirm: true,
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) { setError(res.body); return; }
    const body = res.body as Record<string, unknown>;
    setPaid({ filename: String(body.filename ?? 'pain001.xml'), xmlBase64: String(body.xmlBase64 ?? '') });
    setPreview(null);
    onPaid();
  }, [client, workspaceId, preview, onPaid]);

  const transferColumns: DataTableColumn<Transfer>[] = [
    { key: 'name', header: t('netpay.col.payee'), rowHeader: true, render: (r) => r.creditorName },
    { key: 'kind', header: t('netpay.col.kind'), render: (r) => t(`netpay.kind.${r.kind}`) },
    { key: 'iban', header: t('netpay.col.iban'), render: (r) => r.creditorIban },
    { key: 'amount', header: t('netpay.col.amount'), numeric: true, render: (r) => formatMoney(r.amountMinor, 'CHF') },
  ];

  if (!canPayroll) {
    return caps.can('hr.payroll') ? null : <Status kind="inactive" label={t('netpay.locked')} />;
  }

  const paidNote = paid !== null && (
    <p className="hr-hint" role="status">
      <Status kind="success" label={t('netpay.done')} />
      {paid.xmlBase64 !== '' && (
        <IconButton icon="download" small context={t('netpay.download')} onClick={() => download(paid.filename, paid.xmlBase64)} />
      )}
    </p>
  );

  if (run !== null) {
    return (
      <div className="payroll-step-body">
        {paidNote}
        <DataTable
          columns={transferColumns}
          rows={run.transfers}
          rowKey={(r) => String(r.seq)}
          caption={t('netpay.runCaption', { month: formatCalendar(run.runMonth) })}
          footer={[
            { key: 'name', content: <b>{t('netpay.col.total')}</b> },
            { key: 'kind', content: '' },
            { key: 'iban', content: '' },
            { key: 'amount', content: <b>{formatMoney(run.fileTotalMinor, 'CHF')}</b> },
          ]}
        />
        <p className="payroll-step-meta">
          {run.executionDate === '' ? null : formatCalendar(run.executionDate)}
          {run.status === 'reversed' ? <>{' · '}<Status kind="inactive" label={t('netpay.status.reversed')} /></> : null}
        </p>
      </div>
    );
  }

  return (
    <div className="payroll-step-body">
      {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'netpay.err' })} />}
      {paidNote}
      <div className="payroll-step-row">
        <Field label={t('netpay.bank')}>
          <Select
            value={bankAccountId}
            onChange={(value) => { setBankAccountId(value); setPreview(null); }}
            options={banks.map((b) => ({ value: b.id, label: b.name }))}
            placeholder={t('netpay.bankNone')}
            ariaLabel={t('netpay.bank')}
          />
        </Field>
        <FileDrop
          accept=".csv,text/csv"
          label={t('netpay.read')}
          disabled={busy || !canPay || bankAccountId === ''}
          onFiles={(files) => void onFile(files[0])}
        />
        <IconButton icon="info" small context={t('netpay.oss')} />
      </div>
      {preview !== null && (
        <div className="payroll-preview">
          {preview.ibanWarning && (
            <p className="hr-hint" role="status">
              <Status kind="warn" label={t('netpay.ibanWarning')} />
            </p>
          )}
          {preview.spesenLeftOpen > 0 && (
            <p className="hr-hint" role="status">
              <Status kind="warn" label={t('netpay.spesenLeftOpen', { count: String(preview.spesenLeftOpen) })} />
            </p>
          )}
          <DataTable
            columns={transferColumns}
            rows={preview.transfers}
            rowKey={(r) => String(r.seq)}
            caption={t('netpay.previewCaption', { month: formatCalendar(preview.runMonth) })}
          />
          <p>
            {formatCalendar(preview.executionDate)}{' · '}{formatMoney(preview.fileTotalMinor, 'CHF')}
            {preview.totalOffsetMinor > 0 && <>{' · '}{t('netpay.offset', { amount: formatMoney(preview.totalOffsetMinor, 'CHF') })}</>}
          </p>
          <button
            type="button"
            className="btn btn--accent payroll-action"
            data-money-commit="payroll_net_pay"
            disabled={busy || !canPay}
            onClick={() => void pay()}
          >
            {t('netpay.pay')}
          </button>
        </div>
      )}
    </div>
  );
}

export default PayrollNetPay;
