/**
 * D241 (area 11 Anlagen, an-acq-auto-draft, Studio half): the posted supplier bill lines on an asset account that
 * no asset has taken up yet (`asset_bill_candidates`), and the one act that lays a DRAFT asset for each
 * (`asset_drafts_from_bills`). It posts nothing: acquiring a draft from its bill later adopts the bill entry.
 *
 * It opens as a sheet from the register's header icon while `assets.draft_from_bill` is on, so the register stays
 * in view behind it (the list-with-row-detail layout keeps one screen). The outcome names what was drafted and,
 * in words, why a line was skipped.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { EmptyState, ErrorBanner, Skeleton } from '../../components/states';
import { Status } from '../../components/Status';

const money = (rappen: number): string => formatMoney(rappen, 'CHF');
const newKey = () => crypto.randomUUID();

/** One bill line on an asset account, as `asset_bill_candidates` answers it. */
export interface BillCandidate {
  billId: string;
  billDate: string;
  contactId: string;
  accountId: string;
  accountNumber: string;
  openRappen: number;
}

export function parseBillCandidates(body: unknown): BillCandidate[] {
  const rows = (body as { candidates?: unknown })?.candidates;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof r.billId === 'string')
    .map((r) => ({
      billId: String(r.billId),
      billDate: String(r.billDate ?? ''),
      contactId: String(r.contactId ?? ''),
      accountId: String(r.accountId ?? ''),
      accountNumber: String(r.accountNumber ?? ''),
      openRappen: typeof r.openRappen === 'number' ? r.openRappen : 0,
    }));
}

export interface DraftsOutcome {
  drafted: number;
  skipped: { billId: string; accountId: string; reason: string }[];
}

export function parseDraftsOutcome(body: unknown): DraftsOutcome {
  const b = (body ?? {}) as { drafts?: unknown; skipped?: unknown };
  const skipped = Array.isArray(b.skipped)
    ? b.skipped
        .filter((s): s is Record<string, unknown> => s !== null && typeof s === 'object')
        .map((s) => ({ billId: String(s.billId ?? ''), accountId: String(s.accountId ?? ''), reason: String(s.reason ?? '') }))
    : [];
  return { drafted: Array.isArray(b.drafts) ? b.drafts.length : 0, skipped };
}

/** The skip reasons that have their own sentence; any other is the neutral one (never the code). */
const SKIP_REASONS = ['no_active_category'] as const;

export function skipReasonKey(reason: string): string {
  return (SKIP_REASONS as readonly string[]).includes(reason) ? `assets.billDrafts.skip.${reason}` : 'assets.billDrafts.skip.other';
}

export interface AssetBillDraftsProps {
  workspaceId: string;
  canWrite: boolean;
  /** Names for the ids the candidates carry: the supplier contacts and the chart (`number name`, '' unknown). */
  supplierName: (contactId: string) => string;
  accountName: (accountId: string) => string;
  onClose: () => void;
  /** Called after drafts were laid, so the register re-reads its list. */
  onDrafted: () => void | Promise<void>;
}

export function AssetBillDrafts({ workspaceId, canWrite, supplierName, accountName, onClose, onDrafted }: AssetBillDraftsProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const client = useClient();
  const [rows, setRows] = useState<BillCandidate[] | null>(null);
  const [readError, setReadError] = useState<Err | null>(null);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [outcome, setOutcome] = useState<DraftsOutcome | null>(null);
  const [busy, setBusy] = useState(false);

  const read = useCallback(async () => {
    const res = await client.call('asset_bill_candidates', { workspaceId });
    if (isErr(res.body)) {
      setReadError(res.body);
      setRows([]);
      return;
    }
    setReadError(null);
    setRows(parseBillCandidates(res.body));
  }, [client, workspaceId]);

  useEffect(() => {
    void read();
  }, [read]);

  const draft = async () => {
    setBusy(true);
    setWriteError(null);
    const res = await client.call('asset_drafts_from_bills', { workspaceId, idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    setOutcome(parseDraftsOutcome(res.body));
    await read();
    await onDrafted();
  };

  const columns: DataTableColumn<BillCandidate>[] = [
    { key: 'date', header: t('assets.billDrafts.col.date'), render: (r) => cal.date(r.billDate) },
    { key: 'supplier', name: true, header: t('assets.billDrafts.col.supplier'), render: (r) => supplierName(r.contactId) },
    { key: 'account', header: t('assets.billDrafts.col.account'), render: (r) => accountName(r.accountId) || r.accountNumber },
    { key: 'open', header: t('assets.billDrafts.col.open'), numeric: true, render: (r) => money(r.openRappen) },
  ];
  const count = rows?.length ?? 0;

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('assets.billDrafts.title')}
      closeLabel={t('assets.common.close')}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('assets.register.cancel')}
          </button>
          <button type="button" className="btn btn--secondary" disabled={!canWrite || busy || count === 0} onClick={() => void draft()}>
            {t('assets.billDrafts.create')}
          </button>
        </>
      }
    >
      {readError !== null && <ErrorBanner error={readError} context="read" onRetry={() => void read()} />}
      {writeError !== null && <ErrorBanner error={writeError} />}
      {outcome !== null && (
        <div className="fa-bill-outcome" role="status">
          <Status kind="success" label={t('assets.billDrafts.drafted', { n: String(outcome.drafted) })} />
          {outcome.skipped.length > 0 && (
            <ul aria-label={t('assets.billDrafts.skipped')}>
              {outcome.skipped.map((s, i) => (
                <li key={`${s.billId}-${s.accountId}-${i}`}>{t(skipReasonKey(s.reason), { account: accountName(s.accountId) })}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {rows === null ? (
        <Skeleton rows={3} />
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(r) => `${r.billId}:${r.accountId}`}
          caption={t('assets.billDrafts.title')}
          emptyState={<EmptyState title={t('assets.billDrafts.empty.title')} hint={t('assets.billDrafts.empty.hint')} />}
        />
      )}
    </DetailDrawer>
  );
}
