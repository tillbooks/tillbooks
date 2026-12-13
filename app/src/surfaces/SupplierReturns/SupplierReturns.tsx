/**
 * A55, Einkauf -> Rücksendungen: the Studio surface over the supplier return (D236 ek-ret-doc, ek-ret-credit,
 * ek-ret-reasons, ek-ret-replace). Layout A: the list, and the return opening in place under its row.
 *
 * The money path lives in the engine (`core/procurement/supplierReturn.ts`): this surface calls the
 * supplier_return_* verbs and RENDERS their figures verbatim (the expected credit, the linked credits). Nothing is
 * recomputed here; `formatMoney` only formats integer minor units. Writes are pre-disabled without
 * `manage_master_data` (never shown-then-rejected); the engine is the real gate. The settings (reopen, credit, the
 * reason list, the numbering) live on the Einkauf settings screen, never here.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, hasMessage, refusalText } from '../../components/states';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { IconButton } from '../../components/IconButton';
import { Status, type StatusKind } from '../../components/Status';
import { formatCalendar } from '../../lib/format';
import { parseAmountCh } from '../LandedCosts/parseAmount';
import { bookToday } from '../../lib/bookDay';

const STATUS_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  sent: 'warn',
  credited: 'success',
  closed: 'inactive',
  cancelled: 'inactive',
  reversed: 'inactive',
};

/** The refusal codes this surface words itself (`supplierReturns.errors.<code>`). */
const OWN_ERRORS = new Set([
  'return_exceeds_received',
  'nothing_returnable',
  'receipt_not_posted',
  'line_not_received',
  'return_before_receipt',
  'unknown_reason',
  'return_has_credit',
  'credit_already_linked',
  'correction_exceeds_credit',
  'insufficient_stock',
  'period_locked',
  'invalid_transition',
]);

const newKey = (): string => crypto.randomUUID();
const today = (): string => bookToday();
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const asArray = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

interface ReturnRow {
  id: string;
  number: string;
  kind: string;
  status: string;
  returnDate: string;
  supplierName: string;
  grNumber: string | null;
  currency: string;
  expectedGrossMinor: number;
  creditedGrossMinor: number;
}

interface ReturnLine {
  id: string;
  description: string | null;
  qty: number;
  taxCode: string | null;
  reasonCode: string | null;
  expectedNetMinor: number;
  expectedTaxMinor: number;
  reopenedQty: number;
}

interface Credit {
  id: string;
  creditRef: string;
  amountMinor: number;
  linkedAt: string;
}

interface Detail {
  row: ReturnRow;
  reopenMode: string | null;
  lines: ReturnLine[];
  credits: Credit[];
}

interface ReceiptOption {
  id: string;
  number: string;
  supplierName: string;
}

interface ReturnableLine {
  grLineId: string;
  description: string | null;
  returnableQty: number;
}

function parseRow(r: Record<string, unknown>): ReturnRow {
  return {
    id: str(r.id),
    number: str(r.number),
    kind: str(r.kind),
    status: str(r.status),
    returnDate: str(r.returnDate),
    supplierName: str(r.supplierName),
    grNumber: typeof r.grNumber === 'string' ? r.grNumber : null,
    currency: str(r.currency) || 'CHF',
    expectedGrossMinor: num(r.expectedGrossMinor),
    creditedGrossMinor: num(r.creditedGrossMinor),
  };
}

function parseDetail(body: unknown): Detail | null {
  const b = body as { supplierReturn?: Record<string, unknown>; lines?: unknown; credits?: unknown };
  if (b.supplierReturn === undefined) return null;
  return {
    row: parseRow(b.supplierReturn),
    reopenMode: typeof b.supplierReturn.reopenMode === 'string' ? b.supplierReturn.reopenMode : null,
    lines: asArray<Record<string, unknown>>(b.lines).map((l) => ({
      id: str(l.id),
      description: typeof l.description === 'string' ? l.description : null,
      qty: num(l.qty),
      taxCode: typeof l.taxCode === 'string' ? l.taxCode : null,
      reasonCode: typeof l.reasonCode === 'string' ? l.reasonCode : null,
      expectedNetMinor: num(l.expectedNetMinor),
      expectedTaxMinor: num(l.expectedTaxMinor),
      reopenedQty: num(l.reopenedQty),
    })),
    credits: asArray<Record<string, unknown>>(b.credits).map((c) => ({
      id: str(c.id),
      creditRef: str(c.creditRef),
      amountMinor: num(c.amountMinor),
      linkedAt: str(c.linkedAt),
    })),
  };
}

export function SupplierReturns() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);

  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);

  // The new-return drawer.
  const [createOpen, setCreateOpen] = useState(false);
  const [receipts, setReceipts] = useState<ReceiptOption[]>([]);
  const [grId, setGrId] = useState('');
  const [returnDate, setReturnDate] = useState(today());
  const [reasons, setReasons] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [returnable, setReturnable] = useState<ReturnableLine[]>([]);
  const [qtys, setQtys] = useState<Record<string, string>>({});

  // The credit drawer.
  const [creditOpen, setCreditOpen] = useState(false);
  const [creditRef, setCreditRef] = useState('');
  const [creditAmount, setCreditAmount] = useState('');

  const ownError = useCallback(
    (e: Err | null): string | undefined => (e !== null && OWN_ERRORS.has(e.error) ? refusalText(t, e, { own: 'supplierReturns.errors' }) : undefined),
    [t],
  );

  const listSeq = useRef(0);
  const loadList = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    const mine = ++listSeq.current;
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const res = await client.call('supplier_return_list', { workspaceId });
    if (mine !== listSeq.current) return;
    if (isErr(res.body)) {
      if (res.body.error === 'permission_denied' || res.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const list = asArray<Record<string, unknown>>((res.body as { supplierReturns?: unknown }).supplierReturns).map(parseRow);
    setRows(list);
    setSelectedId((prev) => (prev !== null && list.some((r) => r.id === prev) ? prev : null));
    setLoading(false);
  }, [client, workspaceId]);

  const detailSeq = useRef(0);
  const loadDetail = useCallback(
    async (returnId: string) => {
      if (workspaceId === null) return;
      const mine = ++detailSeq.current;
      const res = await client.call('supplier_return_get', { workspaceId, returnId });
      if (mine !== detailSeq.current) return;
      setDetail(isErr(res.body) ? null : parseDetail(res.body));
    },
    [client, workspaceId],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    detailSeq.current += 1;
    setDetail(null);
    if (selectedId !== null) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const openCreate = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    setReturnDate(today());
    setReason('');
    setQtys({});
    setReturnable([]);
    const res = await client.call('goods_receipt_list', { workspaceId, status: 'posted' });
    const list = isErr(res.body)
      ? []
      : asArray<Record<string, unknown>>((res.body as { goodsReceipts?: unknown }).goodsReceipts).map((g) => ({
          id: str(g.id),
          number: str(g.number),
          supplierName: str(g.supplierName),
        }));
    setReceipts(list);
    setGrId(list[0]?.id ?? '');
    setCreateOpen(true);
  }, [client, workspaceId]);

  // The returnable lines (and the workspace reason list) of the chosen receipt.
  useEffect(() => {
    if (!createOpen || workspaceId === null || grId === '') return;
    let live = true;
    void client.call('supplier_return_returnable', { workspaceId, grId }).then((res) => {
      if (!live || isErr(res.body)) return;
      const body = res.body as { lines?: unknown; reasons?: unknown };
      setReturnable(
        asArray<Record<string, unknown>>(body.lines)
          .map((l) => ({ grLineId: str(l.grLineId), description: typeof l.description === 'string' ? l.description : null, returnableQty: num(l.returnableQty) }))
          .filter((l) => l.returnableQty > 0),
      );
      setReasons(asArray<string>(body.reasons).filter((r) => typeof r === 'string'));
      setQtys({});
    });
    return () => {
      live = false;
    };
  }, [client, createOpen, grId, workspaceId]);

  const reasonLabel = useCallback(
    (code: string | null): string => {
      if (code === null) return '';
      // A reason of the default list has words; a reason the workspace added shows as typed.
      const key = `supplierReturns.reason.${code}`;
      return hasMessage(key) ? t(key) : code;
    },
    [t],
  );

  const submitCreate = async () => {
    if (workspaceId === null) return;
    const lines = returnable
      .map((l) => ({ grLineId: l.grLineId, qty: Number.parseInt(qtys[l.grLineId] ?? '', 10) }))
      .filter((l) => Number.isInteger(l.qty) && l.qty > 0);
    setBusy(true);
    const res = await client.call('supplier_return_create', {
      workspaceId,
      grId,
      returnDate,
      ...(reason === '' ? {} : { reasonCode: reason }),
      lines,
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    setCreateOpen(false);
    await loadList();
    setSelectedId(str((res.body as { supplierReturn?: { id?: unknown } }).supplierReturn?.id));
  };

  const act = async (verb: string, extra: Record<string, unknown> = {}) => {
    if (workspaceId === null || selectedId === null) return;
    setWriteError(null);
    setBusy(true);
    const res = await client.call(verb, { workspaceId, returnId: selectedId, ...extra, idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(res.body)) {
      setWriteError(res.body);
      return false;
    }
    await loadList();
    await loadDetail(selectedId);
    return true;
  };

  // D236 slice E: the return paper (`supplier_return_render`, a read that files nothing), handed over as a download.
  const download = async () => {
    if (workspaceId === null || selectedId === null) return;
    setWriteError(null);
    const res = await client.call('supplier_return_render', { workspaceId, returnId: selectedId });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    const b = res.body as { contentBase64?: unknown; filename?: unknown };
    if (typeof b.contentBase64 !== 'string' || typeof URL.createObjectURL !== 'function') return;
    const bytes = Uint8Array.from(atob(b.contentBase64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = typeof b.filename === 'string' ? b.filename : 'return.pdf';
    a.click();
    URL.revokeObjectURL(url);
  };

  const submitCredit = async () => {
    const amount = parseAmountCh(creditAmount);
    if (amount === null || amount <= 0) {
      setWriteError({ ok: false, error: 'invalid_input' });
      return;
    }
    const done = await act('supplier_return_link_credit', { creditRef: creditRef.trim(), amountMinor: amount });
    if (done === true) setCreditOpen(false);
  };

  const columns: DataTableColumn<ReturnRow>[] = useMemo(
    () => [
      { key: 'number', header: t('supplierReturns.col.number'), render: (r) => r.number, rowHeader: true },
      { key: 'date', header: t('supplierReturns.col.date'), render: (r) => formatCalendar(r.returnDate) },
      { key: 'supplier', header: t('supplierReturns.col.supplier'), render: (r) => r.supplierName },
      { key: 'receipt', header: t('supplierReturns.col.receipt'), render: (r) => (r.kind === 'bonus' ? t('supplierReturns.kind.bonus') : (r.grNumber ?? '')) },
      { key: 'status', header: t('supplierReturns.col.status'), render: (r) => <Status kind={STATUS_KIND[r.status] ?? 'neutral'} label={t(`supplierReturns.status.${r.status}`)} /> },
      { key: 'expected', header: t('supplierReturns.col.expected'), numeric: true, render: (r) => formatMoney(r.expectedGrossMinor, r.currency) },
      { key: 'credited', header: t('supplierReturns.col.credited'), numeric: true, render: (r) => formatMoney(r.creditedGrossMinor, r.currency) },
    ],
    [t],
  );

  const lineColumns: DataTableColumn<ReturnLine>[] = useMemo(
    () => [
      { key: 'desc', header: t('supplierReturns.line.description'), render: (l) => l.description ?? (l.taxCode ?? ''), rowHeader: true },
      { key: 'qty', header: t('supplierReturns.line.qty'), numeric: true, render: (l) => (l.qty > 0 ? String(l.qty) : '') },
      { key: 'reason', header: t('supplierReturns.line.reason'), render: (l) => reasonLabel(l.reasonCode) },
      { key: 'tax', header: t('supplierReturns.line.taxCode'), render: (l) => l.taxCode ?? '' },
      { key: 'net', header: t('supplierReturns.line.net'), numeric: true, render: (l) => formatMoney(l.expectedNetMinor, detail?.row.currency ?? 'CHF') },
      { key: 'vat', header: t('supplierReturns.line.vat'), numeric: true, render: (l) => formatMoney(l.expectedTaxMinor, detail?.row.currency ?? 'CHF') },
    ],
    [t, reasonLabel, detail],
  );

  if (workspaceId === null) return <NoWorkspaceState body={t('supplierReturns.noWorkspace')} />;
  if (denied) return <PermissionDenied />;

  const renderDetail = () => {
    if (detail === null) return null;
    const s = detail.row.status;
    const hasCredit = detail.row.creditedGrossMinor > 0;
    return (
      <section className="srt-detail" aria-label={t('supplierReturns.detailLabel')}>
        <div className="srt-actions">
          <IconButton icon="download" name={t('supplierReturns.action.download')} context={detail.row.number} onClick={() => void download()} />
          <IconButton icon="share" name={t('supplierReturns.action.send')} context={detail.row.number} disabled={!canWrite || busy || s !== 'draft'} onClick={() => void act('supplier_return_send')} />
          <IconButton icon="remove" name={t('supplierReturns.action.cancel')} context={detail.row.number} disabled={!canWrite || busy || s !== 'draft'} onClick={() => void act('supplier_return_cancel')} />
          <IconButton
            icon="link"
            name={t('supplierReturns.action.linkCredit')} context={detail.row.number}
            disabled={!canWrite || busy || s !== 'sent'}
            onClick={() => {
              setWriteError(null);
              setCreditRef('');
              setCreditAmount('');
              setCreditOpen(true);
            }}
          />
          <IconButton icon="done" name={t('supplierReturns.action.close')} context={detail.row.number} disabled={!canWrite || busy || (s !== 'sent' && s !== 'credited')} onClick={() => void act('supplier_return_close')} />
          <IconButton icon="reset" name={t('supplierReturns.action.reopen')} context={detail.row.number} disabled={!canWrite || busy || s !== 'closed'} onClick={() => void act('supplier_return_reopen')} />
          <IconButton
            icon="restore"
            name={t('supplierReturns.action.reverse')} context={detail.row.number}
            disabled={!canWrite || busy || hasCredit || (s !== 'sent' && s !== 'closed')}
            onClick={() => void act('supplier_return_reverse')}
          />
        </div>
        {writeError !== null && !createOpen && !creditOpen && <ErrorBanner error={writeError} message={ownError(writeError)} />}
        <DataTable columns={lineColumns} rows={detail.lines} rowKey={(l) => l.id} caption={t('supplierReturns.linesLabel')} />
        <dl className="srt-figures">
          <dt>{t('supplierReturns.col.expected')}</dt>
          <dd className="t-num">{formatMoney(detail.row.expectedGrossMinor, detail.row.currency)}</dd>
          <dt>{t('supplierReturns.col.credited')}</dt>
          <dd className="t-num">{formatMoney(detail.row.creditedGrossMinor, detail.row.currency)}</dd>
        </dl>
        {detail.credits.length > 0 && (
          <ul className="srt-credits" aria-label={t('supplierReturns.creditsLabel')}>
            {detail.credits.map((c) => (
              <li key={c.id}>
                {c.creditRef} <span className="t-num">{formatMoney(c.amountMinor, detail.row.currency)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  };

  return (
    <div className="srt">
      <SurfaceHeader
        title={t('supplierReturns.title')}
        count={loading ? undefined : rows.length}
        actions={<IconButton icon="add" name={t('supplierReturns.new')} context={t('supplierReturns.title')} disabled={!canWrite} onClick={() => void openCreate()} />}
      />
      {failed && <ErrorBanner context="read" message={t('supplierReturns.error.transport')} onRetry={() => void loadList()} />}
      {loading ? (
        <DataTable columns={columns} rows={[]} rowKey={(r) => r.id} loading skeletonRows={4} />
      ) : rows.length === 0 ? (
        <EmptyState title={t('supplierReturns.empty.title')} {...(canWrite ? { action: { label: t('supplierReturns.new'), onClick: () => void openCreate() } } : {})} />
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          caption={t('supplierReturns.listLabel')}
          isRowCurrent={(r) => r.id === selectedId}
          rowLabel={(r) => `${r.number} ${t(`supplierReturns.status.${r.status}`)} ${r.supplierName}`}
          expand={{
            openKey: selectedId,
            onOpenChange: (key) => setSelectedId(key),
            label: (r) => t('supplierReturns.expandLabel', { number: r.number }),
            render: renderDetail,
          }}
        />
      )}

      {createOpen && (
        <DetailDrawer
          open
          onClose={() => setCreateOpen(false)}
          title={t('supplierReturns.new')}
          closeLabel={t('supplierReturns.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setCreateOpen(false)}>
                {t('supplierReturns.close')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitCreate()} disabled={!canWrite || busy || grId === ''}>
                {t('supplierReturns.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner error={writeError} message={ownError(writeError)} />}
          <div className="form-stack">
            {receipts.length === 0 ? (
              <EmptyState title={t('supplierReturns.noReceipts')} action={{ label: t('nav.goodsReceipts'), to: '/goods-receipts' }} />
            ) : (
              <>
                <Field label={t('supplierReturns.form.receipt')} size="short">
                  <Select
                    id="srt-gr"
                    value={grId}
                    onChange={setGrId}
                    options={receipts.map((r) => ({ value: r.id, label: `${r.number} ${r.supplierName}` }))}
                    ariaLabel={t('supplierReturns.form.receipt')}
                  />
                </Field>
                <Field label={t('supplierReturns.form.date')} size="date">
                  <input id="srt-date" className="field" type="date" value={returnDate} onChange={(e) => setReturnDate(e.target.value)} />
                </Field>
                <Field label={t('supplierReturns.form.reason')} size="short">
                  <Select
                    id="srt-reason"
                    value={reason}
                    onChange={setReason}
                    options={[{ value: '', label: t('supplierReturns.form.noReason') }, ...reasons.map((r) => ({ value: r, label: reasonLabel(r) }))]}
                    ariaLabel={t('supplierReturns.form.reason')}
                  />
                </Field>
                {returnable.length === 0 ? (
                  <p className="srt-muted" role="status">{t('supplierReturns.nothingReturnable')}</p>
                ) : (
                  returnable.map((l) => (
                    <Field key={l.grLineId} label={`${l.description ?? l.grLineId} (${t('supplierReturns.form.max', { qty: l.returnableQty })})`} size="short">
                      <input
                        className="field t-num"
                        inputMode="numeric"
                        aria-label={t('supplierReturns.form.qtyOf', { line: l.description ?? l.grLineId })}
                        value={qtys[l.grLineId] ?? ''}
                        onChange={(e) => setQtys({ ...qtys, [l.grLineId]: e.target.value })}
                      />
                    </Field>
                  ))
                )}
              </>
            )}
          </div>
        </DetailDrawer>
      )}

      {creditOpen && (
        <DetailDrawer
          open
          onClose={() => setCreditOpen(false)}
          title={t('supplierReturns.action.linkCredit')}
          closeLabel={t('supplierReturns.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setCreditOpen(false)}>
                {t('supplierReturns.close')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitCredit()} disabled={!canWrite || busy || creditRef.trim() === ''}>
                {t('supplierReturns.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner error={writeError} message={ownError(writeError)} />}
          <div className="form-stack">
            <Field label={t('supplierReturns.form.creditRef')} size="short">
              <input id="srt-cref" className="field" value={creditRef} onChange={(e) => setCreditRef(e.target.value)} />
            </Field>
            <Field label={t('supplierReturns.form.creditAmount')} size="short">
              <input id="srt-camount" className="field t-num" inputMode="decimal" value={creditAmount} onChange={(e) => setCreditAmount(e.target.value)} />
            </Field>
          </div>
        </DetailDrawer>
      )}
    </div>
  );
}
