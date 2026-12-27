/**
 * A47 (D237): the Anzahlungen an Lieferanten, the Anzahlungen tab of Kreditoren. It sits here, beside
 * the supplier's bills, rather than on the payment run: an Anzahlung is a claim on a supplier that a bill
 * later uses up, and the bill is what it is set off against (DESIGN.md "one action, one place").
 *
 * The list (`list_supplier_prepayments`) with the engine's open total, the figure account 1190 should
 * hold; "Anzahlung erfassen" books one (`create_supplier_prepayment`, Dr 1190 / Cr the bank). A row opens
 * in place: Verrechnen with one of the supplier's open bills (`apply_supplier_prepayment`), Rückzahlung
 * (`refund_supplier_prepayment`), and Stornieren under Mehr (`void_supplier_prepayment`). A chart without
 * the Anzahlung account reads "Konto 1190 fehlt im Kontenplan" (`needs_anzahlung_account`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan, CAP } from '../../lib/capabilities';
import { useT, useTRich, formatDate, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { DataTable } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Status } from '../../components/Status';
import { OverflowMenu } from '../../components/OverflowMenu';
import { EmptyState, ErrorBanner } from '../../components/states';
import { useJustAdded, cutAt, useTableList, type TableColumn } from '../../components/TableList';
import { minorToInput, parseAmountToMinor, parseBills, todayIso, type VendorBill } from './model';
import { parsePrepayments, type Prepayment, type PrepaymentsView } from './kreditorenModel';
import { kreditorenErrorMessage } from './kreditorenErrors';
import { useLookups, type Lookups } from './useLookups';

/** `list_supplier_prepayments` stops here without saying so. */
const PREPAYMENTS_MAX = 1000;
/** An empty list that stays the same object between renders. */
const NONE: Prepayment[] = [];

export interface PrepaymentsProps {
  workspaceId: string;
  onBillsChanged: () => void;
}

export function Prepayments({ workspaceId, onBillsChanged }: PrepaymentsProps) {
  const t = useT();
  const tRich = useTRich();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const canPay = useCan(CAP.pay);
  const canCancel = useCan(CAP.cancelBookings);
  const { lookups } = useLookups(workspaceId);
  const [view, setView] = useState<PrepaymentsView | null>(null);
  const [failed, setFailed] = useState(false);
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setFailed(false);
    const response = await client.call('list_supplier_prepayments', { workspaceId });
    if (mine !== seq.current) return;
    const parsed = isErr(response.body) ? null : parsePrepayments(response.body);
    if (parsed === null) setFailed(true);
    setView(parsed ?? { prepayments: [], openMinor: 0 });
  }, [client, workspaceId]);
  useEffect(() => {
    void load();
  }, [load]);
  const changed = useCallback(() => {
    void load();
    onBillsChanged();
  }, [load, onBillsChanged]);

  const columns = useMemo<TableColumn<Prepayment>[]>(
    () => [
      { key: 'date', header: t('bills.column.billDate'), kind: 'date' },
      { key: 'vendor', name: true, header: t('bills.vendor'), value: (p) => p.vendorName ?? t('bills.unknownVendor') },
      { key: 'text', header: t('bills.prepay.text') },
      { key: 'amount', header: t('bills.prepay.amount'), kind: 'amount', value: (p) => ({ minor: p.amountMinor, currency: p.currency }) },
      { key: 'open', header: t('bills.column.open'), kind: 'amount', value: (p) => (p.status === 'posted' ? { minor: p.openMinor, currency: p.currency } : null) },
      {
        key: 'status',
        header: t('bills.column.status'),
        kind: 'status',
        value: (p) => t(`bills.prepay.status.${prepaymentStatus(p)}`),
        render: (p) => <Status kind={STATUS_KIND[prepaymentStatus(p)]} label={t(`bills.prepay.status.${prepaymentStatus(p)}`)} />,
      },
    ],
    [t],
  );
  const rows = view?.prepayments ?? NONE;
  const list = useTableList<Prepayment>({ id: 'supplier-prepayments', name: t('bills.tabs.prepayments'), columns, rows, rowKey: (p) => p.id, loads: cutAt(rows.length, PREPAYMENTS_MAX), defaultSort: { key: 'date', dir: 'desc' } });
  // The one just booked is opened: a filter of the heads must not keep it out of sight.
  const booked = useJustAdded(list);

  return (
    <div className="bills-subview">
      <div className="bills-subview-bar">
        {view !== null && !failed && (
          <p className="bills-total">
            {tRich('bills.prepay.total', { total: <span className="t-money">{formatMoney(view.openMinor, lookups.baseCurrency)}</span> })}
          </p>
        )}
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={!canPost}
          title={canPost ? undefined : t('bills.needsPostRight')}
          onClick={() => setCreating(true)}
        >
          {t('bills.prepay.new')}
        </button>
      </div>
      {failed && <ErrorBanner message={t('bills.error.transport')} onRetry={() => void load()} />}
      {!failed && (
        <DataTable
          list={list}
          caption={t('bills.prepay.caption')}
          loading={view === null}
          skeletonRows={3}
          rowClassName={(p) => (p.status === 'void' ? 'bills-row--void' : undefined)}
          expand={{
            render: (p) => <PrepaymentDetail key={p.id} workspaceId={workspaceId} prepayment={p} lookups={lookups} canPost={canPost} canPay={canPay} canCancel={canPost && canCancel} onChanged={changed} />,
            label: (p) => t('bills.prepay.open', { vendor: p.vendorName ?? '', date: formatDate(p.date) }),
            name: (p) => p.vendorName ?? formatDate(p.date),
            openKey: openRow,
            onOpenChange: setOpenRow,
          }}
          emptyState={<EmptyState title={t('bills.prepay.empty')} action={canPost ? { label: t('bills.prepay.new'), onClick: () => setCreating(true) } : undefined} />}
        />
      )}
      {creating && (
        <PrepaymentForm
          workspaceId={workspaceId}
          lookups={lookups}
          onClose={() => setCreating(false)}
          onSaved={(id) => {
            setCreating(false);
            booked(id);
            setOpenRow(id);
            changed();
          }}
        />
      )}
    </div>
  );
}

const STATUS_KIND = { void: 'inactive', open: 'pending', settled: 'success' } as const;

function prepaymentStatus(p: Prepayment): keyof typeof STATUS_KIND {
  if (p.status === 'void') return 'void';
  return p.openMinor > 0 ? 'open' : 'settled';
}

function PrepaymentForm({
  workspaceId,
  lookups,
  onClose,
  onSaved,
}: {
  workspaceId: string;
  lookups: Lookups;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const [vendorId, setVendorId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayIso());
  const [bankId, setBankId] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [key] = useState(() => crypto.randomUUID());
  const bank = bankId !== '' ? bankId : (lookups.bankLedgers[0]?.id ?? '');
  const amountMinor = parseAmountToMinor(amount);
  const complete = vendorId !== '' && amountMinor !== null && amountMinor > 0 && date !== '' && bank !== '';

  const save = async () => {
    if (!complete) return;
    setBusy(true);
    setFailure(null);
    const response = await client.call('create_supplier_prepayment', {
      workspaceId,
      vendorId,
      amountMinor,
      date,
      bankAccountId: bank,
      ...(text.trim() === '' ? {} : { text: text.trim() }),
      idempotencyKey: key,
    });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    onSaved((response.body as { supplierPrepaymentId?: unknown }).supplierPrepaymentId as string);
  };

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('bills.prepay.new')}
      closeLabel={t('bills.close')}
      footer={
        <button type="button" className="btn btn--primary" disabled={busy || !complete || !canPost} onClick={() => void save()}>
          {t('bills.prepay.book')}
        </button>
      }
    >
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}
      <div className="bill-form form-stack">
        <Field label={t('bills.vendor')}>
          <Select
            value={vendorId}
            onChange={setVendorId}
            placeholder={t('bills.chooseVendor')}
            options={lookups.vendors.map((v) => ({ value: v.id, label: v.name }))}
            ariaLabel={t('bills.vendor')}
          />
        </Field>
        <div className="bill-pair">
          <Field label={t('bills.prepay.amount')} id="prepay-amount">
            <input className="field t-num" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
          </Field>
          <Field label={t('bills.prepay.date')} id="prepay-date">
            <DateField draft value={date || null} onChange={(iso) => setDate(iso ?? '')} />
          </Field>
        </div>
        <Field label={t('bills.credit.bank')}>
          <Select
            value={bank}
            onChange={setBankId}
            placeholder={t('bills.chooseAccount')}
            options={lookups.bankLedgers.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
            ariaLabel={t('bills.credit.bank')}
          />
        </Field>
        <Field label={t('bills.prepay.text')} id="prepay-text">
          <input className="field" value={text} maxLength={500} onChange={(event) => setText(event.target.value)} />
        </Field>
      </div>
    </DetailDrawer>
  );
}

type Act = 'apply' | 'refund' | 'void';

function PrepaymentDetail({
  workspaceId,
  prepayment,
  lookups,
  canPost,
  canPay,
  canCancel,
  onChanged,
}: {
  workspaceId: string;
  prepayment: Prepayment;
  lookups: Lookups;
  canPost: boolean;
  canPay: boolean;
  canCancel: boolean;
  onChanged: () => void;
}) {
  const t = useT();
  const client = useClient();
  const [act, setAct] = useState<Act | null>(null);
  const [actKey, setActKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [bills, setBills] = useState<VendorBill[] | null>(null);
  const [billId, setBillId] = useState('');
  const [amount, setAmount] = useState(minorToInput(prepayment.openMinor));
  const [bankId, setBankId] = useState('');
  const [date, setDate] = useState(todayIso());
  const bank = bankId !== '' ? bankId : (lookups.bankLedgers[0]?.id ?? '');
  const amountMinor = parseAmountToMinor(amount);

  const begin = (next: Act) => {
    setAct(next);
    setFailure(null);
    setActKey(crypto.randomUUID());
    setAmount(minorToInput(prepayment.openMinor));
  };

  useEffect(() => {
    if (act !== 'apply') return undefined;
    let live = true;
    void client.call('list_vendor_bills', { workspaceId, vendorId: prepayment.vendorId, status: 'posted' }).then((response) => {
      if (!live) return;
      const view = isErr(response.body) ? null : parseBills(response.body);
      setBills((view?.bills ?? []).filter((b) => b.openMinor > 0 && b.currency === prepayment.currency && (b.liveBatchId ?? null) === null));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, prepayment.vendorId, prepayment.currency, act]);

  const run = async (
    action: 'apply_supplier_prepayment' | 'refund_supplier_prepayment' | 'void_supplier_prepayment',
    input: Record<string, unknown>,
  ) => {
    setBusy(true);
    setFailure(null);
    const response = await client.call(action, { workspaceId, supplierPrepaymentId: prepayment.id, ...input, idempotencyKey: actKey });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    setAct(null);
    setActKey(crypto.randomUUID());
    onChanged();
  };

  const chosen = bills?.find((b) => b.id === billId) ?? null;

  return (
    <div className="bills-detail">
      {prepayment.applications.length > 0 && (
        <ul className="bills-detail-list" aria-label={t('bills.prepay.applications')}>
          {prepayment.applications.map((a) => (
            <li key={a.id}>
              <span className="t-num">{formatDate(a.date)}</span>
              <span>{t('bills.credit.appliedTo', { ref: a.vendorBillId })}</span>
              <span className="t-money">{formatMoney(a.amountMinor, prepayment.currency)}</span>
            </li>
          ))}
        </ul>
      )}
      {prepayment.refundedMinor > 0 && (
        <p className="bills-detail-line">
          {t('bills.credit.refunded')} <span className="t-money">{formatMoney(prepayment.refundedMinor, prepayment.currency)}</span>
        </p>
      )}
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}

      {act === 'apply' && (
        <div className="bill-void-confirm" role="group" aria-label={t('bills.prepay.apply')}>
          {bills !== null && bills.length === 0 ? (
            <p className="bill-void-question">{t('bills.credit.noOpenBills')}</p>
          ) : (
            <div className="bill-pair">
              <Field label={t('bills.prepay.bill')}>
                <Select
                  value={billId}
                  onChange={(id) => {
                    setBillId(id);
                    const bill = bills?.find((b) => b.id === id);
                    if (bill !== undefined) setAmount(minorToInput(Math.min(bill.openMinor, prepayment.openMinor)));
                  }}
                  placeholder={t('bills.prepay.chooseBill')}
                  options={(bills ?? []).map((b) => ({
                    value: b.id,
                    label: `${b.vendorReference ?? b.id} · ${formatMoney(b.openMinor, b.currency)}`,
                  }))}
                  ariaLabel={t('bills.prepay.bill')}
                />
              </Field>
              <Field label={t('bills.prepay.applyAmount')} id={`prepay-apply-${prepayment.id}`}>
                <input className="field t-num" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
              </Field>
            </div>
          )}
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy || chosen === null || amountMinor === null || amountMinor <= 0}
              // No day: the engine takes the bill's own where the Anzahlung carries input VAT, so none stands claimed twice.
              onClick={() => void run('apply_supplier_prepayment', { vendorBillId: billId, amountMinor })}
            >
              {t('bills.credit.applyAction')}
            </button>
          </span>
        </div>
      )}

      {act === 'refund' && (
        <div className="bill-void-confirm" role="group" aria-label={t('bills.credit.refund')}>
          <div className="bill-pair">
            <Field label={t('bills.credit.refundAmount')} id={`prepay-refund-${prepayment.id}`}>
              <input className="field t-num" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
            </Field>
            <Field label={t('bills.credit.refundDate')} id={`prepay-refund-date-${prepayment.id}`}>
              <DateField draft value={date || null} onChange={(iso) => setDate(iso ?? '')} />
            </Field>
          </div>
          <Field label={t('bills.credit.bank')}>
            <Select
              value={bank}
              onChange={setBankId}
              placeholder={t('bills.chooseAccount')}
              options={lookups.bankLedgers.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
              ariaLabel={t('bills.credit.bank')}
            />
          </Field>
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy || amountMinor === null || amountMinor <= 0 || bank === '' || date === ''}
              onClick={() => void run('refund_supplier_prepayment', { amountMinor, bankAccountId: bank, date })}
            >
              {t('bills.credit.refundAction')}
            </button>
          </span>
        </div>
      )}

      {act === 'void' && (
        <div className="bill-void-confirm" role="group" aria-labelledby={`prepay-void-${prepayment.id}`}>
          <p id={`prepay-void-${prepayment.id}`} className="bill-void-question">
            {t('bills.prepay.voidQuestion')}
          </p>
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button type="button" className="btn btn--danger btn--sm" disabled={busy} onClick={() => void run('void_supplier_prepayment', {})}>
              {t('bills.voidConfirm.voidAction')}
            </button>
          </span>
        </div>
      )}

      {act === null && prepayment.status === 'posted' && (
        <div className="bills-detail-acts">
          {prepayment.openMinor > 0 && (
            <>
              <button type="button" className="btn btn--secondary btn--sm" disabled={!canPay} onClick={() => begin('apply')}>
                {t('bills.prepay.apply')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" disabled={!canPost} onClick={() => begin('refund')}>
                {t('bills.credit.refund')}
              </button>
            </>
          )}
          <OverflowMenu
            label={t('bills.prepay.more')}
            items={[{ key: 'void', label: t('bills.void'), onSelect: () => begin('void'), danger: true, disabled: !canCancel }]}
          />
        </div>
      )}
    </div>
  );
}
