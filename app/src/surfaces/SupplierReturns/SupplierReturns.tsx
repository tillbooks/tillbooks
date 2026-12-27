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
import { choiceFrom, withHeldChoice, type HeldChoice } from '../../lib/heldChoice';
import { useKept, useKeptDay, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, hasMessage, refusalText } from '../../components/states';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { IconButton } from '../../components/IconButton';
import { Status, type StatusKind } from '../../components/Status';
import { formatCalendar } from '../../lib/format';
import { parseAmountCh } from '../LandedCosts/parseAmount';
import { useSetting } from '../../lib/useSetting';
import { AgreeDrawer, AgreementActions, AgreementNotice, agreedPriceText, agreementRefused, parseAgreement, ReasonForm, type Agreement } from './SupplierReturnAgreement';
import { bookToday } from '../../lib/bookDay';
import { vatWord } from '../../lib/vatWord';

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
  'agreement_required',
  'bonus_already_requested',
  'bonus_agreement_not_counting',
  'return_declined',
  'agreed_qty_above_asked',
  'nothing_agreed',
  'reason_required',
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
  grLineId: string;
  description: string | null;
  qty: number;
  /** What the quantity counts in (`Karton`); null: the item's main unit. */
  purchaseUnit: string | null;
  taxCode: string | null;
  reasonCode: string | null;
  expectedNetMinor: number;
  expectedTaxMinor: number;
  reopenedQty: number;
  /** D353: what was asked for, and the credit agreed per unit; null without an agreement. */
  askedQty: number | null;
  agreedMicro: number | null;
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
  agreement: Agreement | null;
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
  purchaseUnit?: string | null;
}

/** `1 Karton`, or the bare number of an item's main units. */
function withUnit(qty: number, unit: string | null | undefined): string {
  return unit ? `${qty} ${unit}` : String(qty);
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
    agreement: parseAgreement(b.supplierReturn.agreement),
    lines: asArray<Record<string, unknown>>(b.lines).map((l) => ({
      id: str(l.id),
      grLineId: str(l.grLineId),
      description: typeof l.description === 'string' && l.description !== '' ? l.description : typeof l.itemName === 'string' ? l.itemName : null,
      qty: num(l.qty),
      purchaseUnit: typeof l.purchaseUnit === 'string' ? l.purchaseUnit : null,
      taxCode: typeof l.taxCode === 'string' ? l.taxCode : null,
      reasonCode: typeof l.reasonCode === 'string' ? l.reasonCode : null,
      expectedNetMinor: num(l.expectedNetMinor),
      expectedTaxMinor: num(l.expectedTaxMinor),
      reopenedQty: num(l.reopenedQty),
      askedQty: typeof l.askedQty === 'number' ? l.askedQty : null,
      agreedMicro: typeof l.agreedUnitPriceMicro === 'number' ? l.agreedUnitPriceMicro : null,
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
  const kept = useKeptForm(workspaceId, 'supplierReturns.new', { onAct: () => setWriteError(null) });
  // null until a receipt is chosen or a quantity typed: until then the newest one stands.
  const [pickedGr, setPickedGr] = useKept<HeldChoice | null>(kept, 'gr', null);
  const receiptOptions = receipts.map((r) => ({ value: r.id, label: `${r.number} ${r.supplierName}` }));
  const grId = pickedGr?.id ?? receipts[0]?.id ?? '';
  const setGrId = (id: string) => setPickedGr(choiceFrom(withHeldChoice(receiptOptions, pickedGr), id));
  const [returnDate, setReturnDate, seedReturnDate] = useKeptDay(kept, 'returnDate', today);
  const [reasons, setReasons] = useState<string[]>([]);
  const [reason, setReason] = useKept(kept, 'reason', '');
  // The lines of the receipt they were read for; of another one they say nothing.
  const [answered, setAnswered] = useState<{ grId: string; lines: ReturnableLine[]; failed?: true }>({ grId: '', lines: [] });
  const linesRead = answered.grId === grId;
  const returnable = linesRead ? answered.lines : [];
  // By receipt and line, so the quantities of another receipt never travel.
  const [qtys, setQtys] = useKept<Record<string, string>>(kept, 'qtys', {});
  const qtyKey = (grLineId: string) => `${grId}:${grLineId}`;
  // What was typed for a line that can no longer be returned stays in sight and goes out: the engine says why it cannot.
  const goneLines = Object.entries(qtys)
    .filter(([key, qty]) => linesRead && key.startsWith(`${grId}:`) && kept.stands(key, qty.trim() !== ''))
    .map(([key]) => key.slice(grId.length + 1))
    .filter((id) => !returnable.some((l) => l.grLineId === id));

  // D353: the supplier's yes before the goods leave (`supplier_returns.agreement`).
  const agreementMode = useSetting(workspaceId, 'supplier_returns.agreement');
  const agreeing = typeof agreementMode === 'string' && agreementMode !== 'off';
  const [agreeOpen, setAgreeOpen] = useState(false);
  const [declining, setDeclining] = useState(false);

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
    setDeclining(false);
    setWriteError(null);
    if (selectedId !== null) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const openCreate = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    seedReturnDate(today());
    setAnswered({ grId: '', lines: [] });
    const res = await client.call('goods_receipt_list', { workspaceId, status: 'posted' });
    const list = isErr(res.body)
      ? []
      : asArray<Record<string, unknown>>((res.body as { goodsReceipts?: unknown }).goodsReceipts).map((g) => ({
          id: str(g.id),
          number: str(g.number),
          supplierName: str(g.supplierName),
        }));
    setReceipts(list);
    setCreateOpen(true);
  }, [client, workspaceId, seedReturnDate]);

  // The returnable lines (and the workspace reason list) of the chosen receipt.
  useEffect(() => {
    if (!createOpen || workspaceId === null || grId === '') return;
    let live = true;
    void client.call('supplier_return_returnable', { workspaceId, grId }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) {
        setAnswered({ grId, lines: [], failed: true });
        setWriteError(res.body);
        return;
      }
      const body = res.body as { lines?: unknown; reasons?: unknown };
      setAnswered({
        grId,
        lines: asArray<Record<string, unknown>>(body.lines)
          .map((l) => ({ grLineId: str(l.grLineId), description: typeof l.description === 'string' && l.description !== '' ? l.description : typeof l.itemName === 'string' ? l.itemName : null, returnableQty: num(l.returnableQty), purchaseUnit: typeof l.purchaseUnit === 'string' ? l.purchaseUnit : null }))
          .filter((l) => l.returnableQty > 0),
      });
      setReasons(asArray<string>(body.reasons).filter((r) => typeof r === 'string'));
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
    const lines = [...returnable.map((l) => l.grLineId), ...goneLines]
      .map((grLineId) => ({ grLineId, qty: Number.parseInt(qtys[qtyKey(grLineId)] ?? '', 10) }))
      .filter((l) => Number.isInteger(l.qty) && l.qty > 0);
    setBusy(true);
    const res = await client.call('supplier_return_create', {
      idempotencyKey: kept.key(),
      workspaceId,
      grId,
      returnDate,
      ...(reason === '' ? {} : { reasonCode: reason }),
      lines,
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

  const columns = useMemo<TableColumn<ReturnRow>[]>(
    () => [
      { key: 'number', name: true, header: t('supplierReturns.col.number') },
      { key: 'date', header: t('supplierReturns.col.date'), kind: 'date', value: (r) => r.returnDate, render: (r) => formatCalendar(r.returnDate) },
      { key: 'supplier', name: true, header: t('supplierReturns.col.supplier'), value: (r) => r.supplierName },
      { key: 'receipt', header: t('supplierReturns.col.receipt'), value: (r) => (r.kind === 'bonus' ? t('supplierReturns.kind.bonus') : r.grNumber) },
      {
        key: 'status',
        header: t('supplierReturns.col.status'),
        kind: 'status',
        value: (r) => t(`supplierReturns.status.${r.status}`),
        render: (r) => <Status kind={STATUS_KIND[r.status] ?? 'neutral'} label={t(`supplierReturns.status.${r.status}`)} />,
      },
      { key: 'expected', header: t('supplierReturns.col.expected'), kind: 'amount', value: (r) => ({ minor: r.expectedGrossMinor, currency: r.currency }) },
      { key: 'credited', header: t('supplierReturns.col.credited'), kind: 'amount', value: (r) => ({ minor: r.creditedGrossMinor, currency: r.currency }) },
    ],
    [t],
  );
  const list = useTableList<ReturnRow>({ id: 'supplier-returns', columns, rows, rowKey: (r) => r.id, loads: 'all' });

  const lineColumns: DataTableColumn<ReturnLine>[] = useMemo(
    () => [
      { key: 'desc', header: t('supplierReturns.line.description'), render: (l) => l.description ?? vatWord(t, l.taxCode), rowHeader: true },
      { key: 'qty', header: t('supplierReturns.line.qty'), numeric: true, render: (l) => (l.qty > 0 ? withUnit(l.qty, l.purchaseUnit) : '') },
      ...((detail?.lines ?? []).some((l) => l.askedQty !== null && l.askedQty !== l.qty)
        ? [{ key: 'asked', header: t('supplierReturns.agreement.askedQty'), numeric: true, render: (l: ReturnLine) => (l.askedQty === null ? '' : withUnit(l.askedQty, l.purchaseUnit)) }]
        : []),
      ...((detail?.lines ?? []).some((l) => l.agreedMicro !== null)
        ? [{ key: 'agreed', header: t('supplierReturns.agreement.agreedPrice'), numeric: true, render: (l: ReturnLine) => agreedPriceText(l.agreedMicro) }]
        : []),
      { key: 'reason', header: t('supplierReturns.line.reason'), render: (l) => reasonLabel(l.reasonCode) },
      { key: 'tax', header: t('supplierReturns.line.taxCode'), render: (l) => vatWord(t, l.taxCode) },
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
        <AgreementNotice agreement={detail.agreement} />
        <div className="srt-actions">
          {agreeing && detail.row.kind === 'goods' && s === 'draft' && (
            <AgreementActions
              state={detail.agreement?.state ?? null}
              number={detail.row.number}
              disabled={!canWrite || busy}
              onAsk={() => void act('supplier_return_ask')}
              onAgree={() => {
                setWriteError(null);
                setAgreeOpen(true);
              }}
              onDecline={() => setDeclining(true)}
            />
          )}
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
            disabled={!canWrite || !can(CAP.cancelBookings) || busy || hasCredit || (s !== 'sent' && s !== 'closed')}
            onClick={() => void act('supplier_return_reverse')}
          />
        </div>
        {writeError !== null && !createOpen && !creditOpen && !agreeOpen && <ErrorBanner error={writeError} message={ownError(writeError)} />}
        {canWrite && s === 'draft' && agreementRefused(writeError, detail.row.id) && (
          <ReasonForm
            label={t('supplierReturns.agreement.sendAnyway')}
            onSubmit={(reason) => void act('supplier_return_send', { withoutAgreement: true, ...(reason === undefined ? {} : { overrideReason: reason }) })}
            onClose={() => setWriteError(null)}
          />
        )}
        {declining && s === 'draft' && (
          <ReasonForm
            label={t('supplierReturns.agreement.decline')}
            onSubmit={(reason) => {
              setDeclining(false);
              void act('supplier_return_decline', reason === undefined ? {} : { reason });
            }}
            onClose={() => setDeclining(false)}
          />
        )}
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
        {...(loading ? {} : list.count)}
        actions={
          <>
            <TableGear />
            <IconButton icon="add" name={t('supplierReturns.new')} context={t('supplierReturns.title')} disabled={!canWrite} onClick={() => void openCreate()} />
          </>
        }
      />
      {failed && <ErrorBanner context="read" message={t('supplierReturns.error.transport')} onRetry={() => void loadList()} />}
      <DataTable
        list={list}
        caption={t('supplierReturns.listLabel')}
        loading={loading}
        skeletonRows={4}
        emptyState={<EmptyState title={t('supplierReturns.empty.title')} {...(canWrite ? { action: { label: t('supplierReturns.new'), onClick: () => void openCreate() } } : {})} />}
        isRowCurrent={(r) => r.id === selectedId}
        rowLabel={(r) => `${r.number} ${t(`supplierReturns.status.${r.status}`)} ${r.supplierName}`}
        expand={{
          openKey: selectedId,
          onOpenChange: (key) => setSelectedId(key),
          label: (r) => t('supplierReturns.expandLabel', { number: r.number }),
          name: (r) => r.number,
          render: renderDetail,
        }}
      />

      {createOpen && (
        <DetailDrawer
          open
          onClose={() => setCreateOpen(false)}
          title={t('supplierReturns.new')}
          closeLabel={t('supplierReturns.close')}
          kept={kept}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setCreateOpen(false)}>
                {t('supplierReturns.close')}
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void submitCreate()} disabled={!canWrite || busy || grId === '' || !linesRead}>
                {t('supplierReturns.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner error={writeError} message={ownError(writeError)} />}
          <div className="form-stack">
            {receipts.length === 0 && pickedGr === null ? (
              <EmptyState title={t('supplierReturns.noReceipts')} action={{ label: t('nav.goodsReceipts'), to: '/goods-receipts' }} />
            ) : (
              <>
                <Field label={t('supplierReturns.form.receipt')} size="short">
                  <Select
                    id="srt-gr"
                    value={grId}
                    onChange={setGrId}
                    options={withHeldChoice(receiptOptions, pickedGr)}
                    ariaLabel={t('supplierReturns.form.receipt')}
                  />
                </Field>
                <Field label={t('supplierReturns.form.date')} size="date">
                  <DateField draft id="srt-date" value={returnDate || null} onChange={(iso) => setReturnDate(iso ?? '')} />
                </Field>
                <Field label={t('supplierReturns.form.reason')} size="short">
                  <Select
                    id="srt-reason"
                    value={reason}
                    onChange={setReason}
                    options={withHeldChoice([{ value: '', label: t('supplierReturns.form.noReason') }, ...reasons.map((r) => ({ value: r, label: reasonLabel(r) }))], { id: reason, label: reasonLabel(reason) })}
                    ariaLabel={t('supplierReturns.form.reason')}
                  />
                </Field>
                {linesRead && answered.failed !== true && returnable.length === 0 && goneLines.length === 0 && <p className="srt-muted" role="status">{t('supplierReturns.nothingReturnable')}</p>}
                {[
                  ...returnable.map((l) => ({ id: l.grLineId, name: l.description ?? t('states.nameMissing'), label: `${l.description ?? t('states.nameMissing')} (${t('supplierReturns.form.max', { qty: withUnit(l.returnableQty, l.purchaseUnit) })})` })),
                  ...goneLines.map((id) => ({ id, name: t('shell.kept.gone'), label: t('shell.kept.gone') })),
                ].map((l) => (
                  <Field key={l.id} label={l.label} size="short">
                    <input
                      className="field t-num"
                      inputMode="numeric"
                      aria-label={t('supplierReturns.form.qtyOf', { line: l.name })}
                      value={qtys[qtyKey(l.id)] ?? ''}
                      onChange={(e) => {
                        setGrId(grId);
                        setQtys({ ...qtys, [qtyKey(l.id)]: e.target.value });
                      }}
                    />
                  </Field>
                ))}
              </>
            )}
          </div>
        </DetailDrawer>
      )}

      {agreeOpen && detail !== null && (
        <AgreeDrawer
          lines={detail.lines.map((l) => ({ grLineId: l.grLineId, label: l.description ?? '', qty: l.qty, unit: l.purchaseUnit ?? '' }))}
          currency={detail.row.currency}
          busy={busy}
          error={writeError}
          message={ownError(writeError)}
          onClose={() => setAgreeOpen(false)}
          onSave={(input) => void act('supplier_return_agree', input).then((done) => (done === true ? setAgreeOpen(false) : undefined))}
        />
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
