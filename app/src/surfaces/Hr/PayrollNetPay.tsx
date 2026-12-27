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
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { ALLOW_ALL, useCan, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { formatCalendar } from '../../lib/format';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { ErrorBanner, refusalText } from '../../components/states';
import { FileDrop } from '../../components/FileDrop';
import { Status } from '../../components/Status';
import { PageExplain } from '../../components/PageExplain';
import { PayrollClaims, isListed, type NetClaim, type ReadClaims } from './PayrollClaims';

const newKey = () => crypto.randomUUID();
const NO_TRANSFERS: Transfer[] = [];
const transferKey = (r: Transfer): string => String(r.seq);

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
  /** Lohn L1c (R-L28, R-L38): a claim-only run records what a person owes back and pays nothing. */
  claimOnly: boolean;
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

/** D281 (loh-run-release): a run prepared under payroll.run_release_by_other, waiting for another person. */
interface Awaiting {
  releaseRequestId: string;
  bankAccountId: string;
  fileTotalMinor: number;
  preparedBy: string;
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

/** One run as `list_payroll_net_pay_runs` sends it. Someone whose whole wage was kept has no transfer and is listed too. */
export function asRun(x: unknown): Run {
  const r = x as Record<string, unknown>;
  const transfers = asTransfers(r.transfers);
  const kept = (Array.isArray(r.keptEntirely) ? (r.keptEntirely as Record<string, unknown>[]) : []).map((k, i) => ({
    seq: transfers.length + i + 1, employeeId: String(k.employeeId ?? ''), kind: 'kept', creditorName: String(k.employeeName ?? ''), creditorIban: '', amountMinor: 0,
  }));
  return {
    runId: String(r.runId),
    runMonth: String(r.runMonth ?? ''),
    executionDate: String(r.executionDate ?? ''),
    fileTotalMinor: Number(r.fileTotalMinor ?? 0),
    totalOffsetMinor: Number(r.totalOffsetMinor ?? 0),
    nbOfTxs: Number(r.nbOfTxs ?? 0),
    status: String(r.status ?? 'standing'),
    transfers: [...transfers, ...kept],
    claimOnly: r.kind === 'claim_only',
  };
}

/** Per-person pay is not asked for while the capabilities are still unknown (the gates fail open while loading). */
export function useCanPayroll(): boolean {
  const caps = useCapabilities();
  return caps.can('hr.payroll') && (caps === ALLOW_ALL || caps.whoami !== null);
}

const unread: ReadClaims = () => Promise.resolve(null);

export function PayrollNetPay({ runMonth, run, claims = null, claimsFailed = false, onReadClaims = unread, onClaimSettled, onPaid }: {
  runMonth: string;
  run: Run | null;
  /** The month's net-pay claims (`list_payroll_net_claims`), or null while they are unread or `claimsFailed`. */
  claims?: NetClaim[] | null;
  claimsFailed?: boolean;
  onReadClaims?: ReadClaims;
  onClaimSettled?: () => void;
  onPaid: () => void;
}) {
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
  const [awaiting, setAwaiting] = useState<Awaiting[]>([]);

  // Who is paid and how much is never hidden.
  const transferColumns = useMemo<TableColumn<Transfer>[]>(
    () => [
      { key: 'name', header: t('netpay.col.payee'), name: true, fill: true, value: (r) => r.creditorName },
      { key: 'kind', header: t('netpay.col.kind'), kind: 'category', value: (r) => t(`netpay.kind.${r.kind}`) },
      { key: 'iban', header: t('netpay.col.iban'), value: (r) => r.creditorIban },
      { key: 'amount', header: t('netpay.col.amount'), kind: 'amount', always: true, value: (r) => ({ minor: r.amountMinor, currency: 'CHF' }) },
    ],
    [t],
  );
  // The transfers of a run stand or fall together (one file): they sort, and none is ever filtered out of sight. Another
  // month is another list, so no sort of one is remembered for the next.
  const paidList = useTableList<Transfer>({
    id: 'hr-net-pay',
    name: t('payroll.page.step.net'),
    columns: transferColumns,
    rows: run?.transfers ?? NO_TRANSFERS,
    rowKey: transferKey,
    loads: 'all',
    filterable: false,
    remember: false,
    configurable: canPayroll && run !== null && !run.claimOnly,
  });
  // What is about to be paid: the form of the file, every column of it stands.
  const previewList = useTableList<Transfer>({
    id: 'hr-net-pay-preview',
    columns: transferColumns,
    rows: preview?.transfers ?? NO_TRANSFERS,
    rowKey: transferKey,
    loads: 'all',
    filterable: false,
    remember: false,
    configurable: false,
  });

  const loadAwaiting = useCallback(async () => {
    if (workspaceId === null || !canPayroll || run !== null) return;
    const res = await client.call('list_payroll_net_pay_runs', { workspaceId, runMonth });
    if (isErr(res.body)) return;
    const list = (res.body as Record<string, unknown>).awaitingRelease;
    setAwaiting(
      (Array.isArray(list) ? list : []).map((x) => {
        const r = x as Record<string, unknown>;
        return { releaseRequestId: String(r.releaseRequestId), bankAccountId: String(r.bankAccountId ?? ''), fileTotalMinor: Number(r.fileTotalMinor ?? 0), preparedBy: String(r.preparedBy ?? '') };
      }),
    );
  }, [client, workspaceId, canPayroll, run, runMonth]);

  useEffect(() => { void loadAwaiting(); }, [loadAwaiting]);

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
    setPreview(null);
    // Under payroll.run_release_by_other the confirm only prepares: nothing is booked and no file exists yet.
    if (body.awaitingRelease === true) { void loadAwaiting(); return; }
    setPaid({ filename: String(body.filename ?? 'pain001.xml'), xmlBase64: String(body.xmlBase64 ?? '') });
    onPaid();
  }, [client, workspaceId, preview, onPaid, loadAwaiting]);

  /** Release (another person) or withdraw a prepared run. The engine refuses the preparer and an agent seat. */
  const decide = useCallback(async (item: Awaiting, withdraw: boolean) => {
    if (workspaceId === null) return;
    setError(null);
    setBusy(true);
    const res = await client.call('payroll_net_pay', {
      workspaceId,
      runMonth,
      bankAccountId: item.bankAccountId,
      releaseRequestId: item.releaseRequestId,
      ...(withdraw ? { withdraw: true } : {}),
      confirm: true,
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) { setError(res.body); return; }
    void loadAwaiting();
    if (withdraw) return;
    const body = res.body as Record<string, unknown>;
    setPaid({ filename: String(body.filename ?? 'pain001.xml'), xmlBase64: String(body.xmlBase64 ?? '') });
    onPaid();
  }, [client, workspaceId, runMonth, onPaid, loadAwaiting]);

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

  const listed = claims === null ? null : claims.filter(isListed);
  const claimList = (listed === null || listed.length > 0) && (
    <PayrollClaims claims={listed} failed={claimsFailed} onRead={onReadClaims} onSettled={onClaimSettled ?? onPaid} />
  );

  if (run !== null && run.claimOnly) {
    return (
      <div className="payroll-step-body">
        {run.status === 'reversed' ? (
          <Status kind="inactive" label={t('netpay.status.reversed')} />
        ) : (
          claimList || <Status kind="warn" label={t('payroll.page.state.claim')} />
        )}
      </div>
    );
  }

  if (run !== null) {
    return (
      <div className="payroll-step-body">
        {paidNote}
        <DataTable
          list={paidList}
          caption={t('netpay.runCaption', { month: formatCalendar(run.runMonth) })}
          footer={[
            { key: 'name', content: <b>{t('netpay.col.total')}</b> },
            { key: 'kind', content: '' },
            { key: 'iban', content: '' },
            { key: 'amount', content: <b>{run.nbOfTxs === 0 ? t('netpay.nothingWired') : formatMoney(run.fileTotalMinor, 'CHF')}</b> },
          ]}
        />
        <p className="payroll-step-meta">
          {run.executionDate === '' ? null : formatCalendar(run.executionDate)}
          {run.status === 'reversed' ? <>{' · '}<Status kind="inactive" label={t('netpay.status.reversed')} /></> : null}
        </p>
        {/* A run that paid others can carry one person's negative net: it is settled here too. */}
        {claimList}
      </div>
    );
  }

  return (
    <div className="payroll-step-body">
      {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'netpay.err' })} />}
      {paidNote}
      {/* No run stands, but money may: a repayment or a write-off of a run that was reversed. */}
      {claimList}
      {awaiting.map((item) => (
        <div key={item.releaseRequestId} className="payroll-step-row">
          <Status kind="warn" label={t('netpay.awaiting', { amount: formatMoney(item.fileTotalMinor, 'CHF'), who: item.preparedBy })} />
          <button
            type="button"
            className="btn btn--accent payroll-action"
            data-money-commit="payroll_net_pay"
            disabled={busy || !canPay}
            onClick={() => void decide(item, false)}
          >
            {t('netpay.release')}
          </button>
          <IconButton quiet={false} icon="close" small context={t('netpay.withdraw')} disabled={busy || !canPay} onClick={() => void decide(item, true)} />
        </div>
      ))}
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
        <PageExplain of="wagePayment" />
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
            list={previewList}
            caption={t('netpay.previewCaption', { month: formatCalendar(preview.runMonth) })}
          />
          <p>
            {formatCalendar(preview.executionDate)}{' · '}{preview.transfers.length === 0 ? t('netpay.nothingWired') : formatMoney(preview.fileTotalMinor, 'CHF')}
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
