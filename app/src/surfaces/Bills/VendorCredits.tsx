/**
 * A49 (D237): the supplier credit notes, the Gutschriften tab of Kreditoren. Layout A: the list, and a
 * row opens in place with its set-offs and its acts.
 *
 *  - Erfassen: a drawer (`create_vendor_credit`). From a bill ("Gutschrift erfassen" on its row or under
 *    the drawer's Mehr) the bill is named (`correctsBillId`) and the engine takes the supplier, the code
 *    and the account from it; without a bill the supplier, the account and the code are asked.
 *    "Buchen" creates and posts in one act (`post_vendor_credit`); "Als Entwurf speichern" only drafts.
 *  - Buchen a draft, Verrechnen a posted credit with the open bills of the same supplier and currency
 *    (`apply_vendor_credit`), Rückzahlung to the ledger bank account (`refund_vendor_credit`), and
 *    Stornieren under Mehr (`void_vendor_credit`), asked first.
 *
 * Every figure is the engine's: the gross, what is applied, refunded and open. One key per act (D153).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan, CAP } from '../../lib/capabilities';
import { useT, formatDate, formatMoney } from '../../i18n';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Status, type StatusKind } from '../../components/Status';
import { OverflowMenu } from '../../components/OverflowMenu';
import { EmptyState, ErrorBanner } from '../../components/states';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { minorToInput, parseAmountToMinor, parseBill, parseBills, todayIso, type VendorBill } from './model';
import { parseCredits, type VendorCredit } from './kreditorenModel';
import { kreditorenErrorMessage } from './kreditorenErrors';
import { useLookups, type Lookups } from './useLookups';

function creditStatusKind(credit: VendorCredit): StatusKind {
  if (credit.status === 'void') return 'inactive';
  if (credit.status === 'draft') return 'neutral';
  return credit.openMinor > 0 ? 'pending' : 'success';
}

function creditStatusWord(credit: VendorCredit): string {
  if (credit.status !== 'posted') return credit.status;
  return credit.openMinor > 0 ? 'open' : 'settled';
}

export interface VendorCreditsProps {
  workspaceId: string;
  /** A bill to credit (`?creditFor=`): the form opens with it named. */
  creditFor: string | null;
  onCreditForDone: () => void;
  /** A set-off moved the open amount of bills: the Kreditoren list re-reads. */
  onBillsChanged: () => void;
}

export function VendorCredits({ workspaceId, creditFor, onCreditForDone, onBillsChanged }: VendorCreditsProps) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const { lookups } = useLookups(workspaceId);
  const [credits, setCredits] = useState<VendorCredit[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setFailed(false);
    const response = await client.call('list_vendor_credits', { workspaceId });
    if (mine !== seq.current) return;
    const parsed = isErr(response.body) ? null : parseCredits(response.body);
    if (parsed === null) setFailed(true);
    setCredits(parsed ?? []);
  }, [client, workspaceId]);
  useEffect(() => {
    void load();
  }, [load]);

  const changed = useCallback(() => {
    void load();
    onBillsChanged();
  }, [load, onBillsChanged]);

  const columns: DataTableColumn<VendorCredit>[] = [
    { key: 'date', header: t('bills.column.billDate'), render: (c) => <span className="bills-nowrap">{formatDate(c.creditDate)}</span> },
    {
      key: 'vendor',
      header: t('bills.vendor'),
      render: (c) => (
        <span className="bills-clip" title={c.vendorName ?? ''}>
          {c.vendorName ?? t('bills.unknownVendor')}
        </span>
      ),
    },
    { key: 'reference', header: t('bills.credit.number'), render: (c) => c.vendorReference ?? '' },
    { key: 'gross', header: t('bills.column.gross'), numeric: true, render: (c) => formatMoney(c.grossMinor, c.currency) },
    { key: 'open', header: t('bills.column.open'), numeric: true, render: (c) => (c.status === 'posted' ? formatMoney(c.openMinor, c.currency) : '') },
    {
      key: 'status',
      header: t('bills.column.status'),
      render: (c) => <Status kind={creditStatusKind(c)} label={t(`bills.credit.status.${creditStatusWord(c)}`)} />,
    },
  ];

  return (
    <div className="bills-subview">
      <div className="bills-subview-bar">
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={!canPost}
          title={canPost ? undefined : t('bills.needsPostRight')}
          onClick={() => setCreating(true)}
        >
          {t('bills.credit.new')}
        </button>
      </div>
      {failed && <ErrorBanner message={t('bills.error.transport')} onRetry={() => void load()} />}
      {!failed && (
        <DataTable
          columns={columns}
          rows={credits ?? []}
          rowKey={(c) => c.id}
          caption={t('bills.credit.caption')}
          loading={credits === null}
          skeletonRows={3}
          rowClassName={(c) => (c.status === 'void' ? 'bills-row--void' : undefined)}
          expand={{
            render: (credit) => (
              <CreditDetail
                key={credit.id}
                workspaceId={workspaceId}
                credit={credit}
                lookups={lookups}
                canPost={canPost}
                onChanged={changed}
              />
            ),
            label: (c) => t('bills.credit.open', { ref: c.vendorReference ?? formatDate(c.creditDate) }),
            openKey: openRow,
            onOpenChange: setOpenRow,
          }}
          emptyState={<EmptyState title={t('bills.credit.empty')} action={canPost ? { label: t('bills.credit.new'), onClick: () => setCreating(true) } : undefined} />}
        />
      )}
      {(creating || creditFor !== null) && (
        <CreditForm
          workspaceId={workspaceId}
          correctsBillId={creditFor}
          lookups={lookups}
          onClose={() => {
            setCreating(false);
            onCreditForDone();
          }}
          onSaved={(id) => {
            setCreating(false);
            onCreditForDone();
            setOpenRow(id);
            changed();
          }}
        />
      )}
    </div>
  );
}

// --- the form ------------------------------------------------------------------------------------------

interface CreditFormProps {
  workspaceId: string;
  correctsBillId: string | null;
  lookups: Lookups;
  onClose: () => void;
  onSaved: (creditId: string) => void;
}

function CreditForm({ workspaceId, correctsBillId, lookups, onClose, onSaved }: CreditFormProps) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const [bill, setBill] = useState<VendorBill | null>(null);
  const [vendorId, setVendorId] = useState('');
  const [creditDate, setCreditDate] = useState(todayIso());
  const [amount, setAmount] = useState('');
  const [accountId, setAccountId] = useState('');
  const [taxCode, setTaxCode] = useState('');
  const [reference, setReference] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  // One key for the act of recording this credit note; the created draft is remembered, so a "Buchen"
  // whose post was refused posts THAT draft on the retry instead of creating a second one.
  const [createKey] = useState(() => crypto.randomUUID());
  const [postKey] = useState(() => crypto.randomUUID());
  const created = useRef<string | null>(null);

  useEffect(() => {
    if (correctsBillId === null) return undefined;
    let live = true;
    void client.call('get_vendor_bill', { workspaceId, vendorBillId: correctsBillId }).then((response) => {
      if (!live || isErr(response.body)) return;
      const read = parseBill((response.body as { vendorBill?: unknown }).vendorBill);
      setBill(read);
      if (read !== null) setVendorId(read.vendorId);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, correctsBillId]);

  const amountMinor = parseAmountToMinor(amount);
  const fromBill = correctsBillId !== null;
  const complete =
    amountMinor !== null && amountMinor > 0 && creditDate !== '' && (fromBill ? bill !== null : vendorId !== '' && accountId !== '' && taxCode !== '');

  const save = async (post: boolean) => {
    if (!complete || amountMinor === null) return;
    setBusy(true);
    setFailure(null);
    let id = created.current;
    if (id === null) {
      const response = await client.call('create_vendor_credit', {
        workspaceId,
        creditDate,
        amountMinor,
        ...(fromBill ? { correctsBillId } : { vendorId, expenseAccountId: accountId, taxCode }),
        ...(reference.trim() === '' ? {} : { vendorReference: reference.trim() }),
        ...(text.trim() === '' ? {} : { text: text.trim() }),
        idempotencyKey: createKey,
      });
      if (isErr(response.body)) {
        setBusy(false);
        setFailure(response.body);
        return;
      }
      id = (response.body as { vendorCreditId?: unknown }).vendorCreditId as string;
      created.current = id;
    }
    if (post) {
      const posted = await client.call('post_vendor_credit', { workspaceId, vendorCreditId: id, idempotencyKey: postKey });
      if (isErr(posted.body)) {
        setBusy(false);
        setFailure(posted.body);
        return;
      }
    }
    setBusy(false);
    onSaved(id);
  };

  const footer = (
    <>
      <button type="button" className="btn btn--ghost" disabled={busy || !complete || !canPost} onClick={() => void save(false)}>
        {t('bills.saveDraft')}
      </button>
      <button type="button" className="btn btn--primary" disabled={busy || !complete || !canPost} onClick={() => void save(true)}>
        {t('bills.post')}
      </button>
    </>
  );

  return (
    <DetailDrawer open onClose={onClose} title={t('bills.credit.new')} closeLabel={t('bills.close')} footer={footer}>
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}
      <div className="bill-form form-stack">
        {fromBill ? (
          <p className="bill-frozen">
            {bill === null
              ? t('bills.credit.forBillLoading')
              : t('bills.credit.forBill', {
                  ref: bill.vendorReference ?? bill.id,
                  vendor: bill.vendorName ?? '',
                  gross: formatMoney(bill.grossMinor, bill.currency),
                })}
          </p>
        ) : (
          <Field label={t('bills.vendor')}>
            <Select
              value={vendorId}
              onChange={setVendorId}
              placeholder={t('bills.chooseVendor')}
              options={lookups.vendors.map((v) => ({ value: v.id, label: v.name }))}
              ariaLabel={t('bills.vendor')}
            />
          </Field>
        )}
        <div className="bill-pair">
          <Field label={t('bills.credit.date')} id="credit-date">
            <input className="field" type="date" value={creditDate} onChange={(event) => setCreditDate(event.target.value)} />
          </Field>
          <Field label={t('bills.credit.number')} id="credit-reference">
            <input className="field" value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} />
          </Field>
        </div>
        <Field label={t('bills.credit.amount')} id="credit-amount">
          <input className="field t-num" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
        </Field>
        {!fromBill && (
          <div className="bill-pair">
            <Field label={t('bills.expenseAccount')}>
              <Select
                value={accountId}
                onChange={setAccountId}
                placeholder={t('bills.chooseAccount')}
                options={lookups.expenseAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
                ariaLabel={t('bills.expenseAccount')}
              />
            </Field>
            <Field label={t('bills.vatCode')}>
              <Select
                value={taxCode}
                onChange={setTaxCode}
                placeholder={t('bills.chooseVat')}
                options={[{ value: 'none', label: t('bills.noVat') }, ...lookups.taxCodes.map((c) => ({ value: c.code, label: c.label }))]}
                ariaLabel={t('bills.vatCode')}
              />
            </Field>
          </div>
        )}
        <Field label={t('bills.credit.text')} id="credit-text">
          <input className="field" value={text} maxLength={500} onChange={(event) => setText(event.target.value)} />
        </Field>
      </div>
    </DetailDrawer>
  );
}

// --- one credit, opened ----------------------------------------------------------------------------------

type Act = 'apply' | 'refund' | 'void';

interface CreditDetailProps {
  workspaceId: string;
  credit: VendorCredit;
  lookups: Lookups;
  canPost: boolean;
  onChanged: () => void;
}

function CreditDetail({ workspaceId, credit, lookups, canPost, onChanged }: CreditDetailProps) {
  const t = useT();
  const canPay = useCan(CAP.pay);
  const client = useClient();
  const askReason = useAskReason();
  const [act, setAct] = useState<Act | null>(null);
  const [actKey, setActKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [bills, setBills] = useState<VendorBill[] | null>(null);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [refund, setRefund] = useState(minorToInput(credit.openMinor));
  const [bankId, setBankId] = useState('');
  const [refundDate, setRefundDate] = useState(todayIso());
  const [reason, setReason] = useState('');
  const bank = bankId !== '' ? bankId : (lookups.bankLedgers[0]?.id ?? '');

  const begin = (next: Act) => {
    setAct(next);
    setFailure(null);
    setActKey(crypto.randomUUID());
  };

  // The open bills of this supplier in the credit's currency: the only ones a set-off may name.
  useEffect(() => {
    if (act !== 'apply') return undefined;
    let live = true;
    void client.call('list_vendor_bills', { workspaceId, vendorId: credit.vendorId, status: 'posted' }).then((response) => {
      if (!live) return;
      const view = isErr(response.body) ? null : parseBills(response.body);
      setBills((view?.bills ?? []).filter((b) => b.openMinor > 0 && b.currency === credit.currency && (b.liveBatchId ?? null) === null));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, credit.vendorId, credit.currency, act]);

  const applications = useMemo(
    () =>
      Object.entries(amounts)
        .map(([vendorBillId, text]) => ({ vendorBillId, amountMinor: parseAmountToMinor(text) }))
        .filter((a): a is { vendorBillId: string; amountMinor: number } => a.amountMinor !== null && a.amountMinor > 0),
    [amounts],
  );
  const refundMinor = parseAmountToMinor(refund);

  const run = async (action: 'post_vendor_credit' | 'apply_vendor_credit' | 'refund_vendor_credit' | 'void_vendor_credit', input: Record<string, unknown>) => {
    setBusy(true);
    setFailure(null);
    const response = await client.call(action, { workspaceId, vendorCreditId: credit.id, ...input, idempotencyKey: actKey });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    // The list re-reads the credit, and the Kreditoren list the bills a set-off moved.
    setAct(null);
    setActKey(crypto.randomUUID());
    onChanged();
  };

  const billName = (id: string) => bills?.find((b) => b.id === id)?.vendorReference ?? id;
  const why = askReason ? optionalReason(reason) : undefined;

  return (
    <div className="bills-detail">
      {credit.applications.length > 0 && (
        <ul className="bills-detail-list" aria-label={t('bills.credit.applications')}>
          {credit.applications.map((a) => (
            <li key={a.id}>
              <span className="t-num">{formatDate(a.date)}</span>
              <span>{t('bills.credit.appliedTo', { ref: billName(a.vendorBillId) })}</span>
              <span className="t-money">{formatMoney(a.amountMinor, credit.currency)}</span>
            </li>
          ))}
        </ul>
      )}
      {credit.refundedMinor > 0 && (
        <p className="bills-detail-line">
          {t('bills.credit.refunded')} <span className="t-money">{formatMoney(credit.refundedMinor, credit.currency)}</span>
        </p>
      )}
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}

      {act === 'apply' && (
        <div className="bill-void-confirm" role="group" aria-label={t('bills.credit.apply')}>
          {bills === null ? null : bills.length === 0 ? (
            <p className="bill-void-question">{t('bills.credit.noOpenBills')}</p>
          ) : (
            <ul className="bills-detail-list">
              {bills.map((b) => (
                <li key={b.id}>
                  <span>{b.vendorReference ?? b.id}</span>
                  <span className="t-money">{formatMoney(b.openMinor, b.currency)}</span>
                  <input
                    className="field t-num bills-amount-input"
                    inputMode="decimal"
                    aria-label={t('bills.credit.applyAmount', { ref: b.vendorReference ?? b.id })}
                    value={amounts[b.id] ?? ''}
                    placeholder={minorToInput(Math.min(b.openMinor, credit.openMinor))}
                    onChange={(event) => setAmounts((prev) => ({ ...prev, [b.id]: event.target.value }))}
                  />
                </li>
              ))}
            </ul>
          )}
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy || applications.length === 0}
              onClick={() => void run('apply_vendor_credit', { applications })}
            >
              {t('bills.credit.applyAction')}
            </button>
          </span>
        </div>
      )}

      {act === 'refund' && (
        <div className="bill-void-confirm" role="group" aria-label={t('bills.credit.refund')}>
          <div className="bill-pair">
            <Field label={t('bills.credit.refundAmount')} id={`credit-refund-${credit.id}`}>
              <input className="field t-num" inputMode="decimal" value={refund} onChange={(event) => setRefund(event.target.value)} />
            </Field>
            <Field label={t('bills.credit.refundDate')} id={`credit-refund-date-${credit.id}`}>
              <input className="field" type="date" value={refundDate} onChange={(event) => setRefundDate(event.target.value)} />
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
              disabled={busy || refundMinor === null || refundMinor <= 0 || bank === '' || refundDate === ''}
              onClick={() => void run('refund_vendor_credit', { amountMinor: refundMinor, bankAccountId: bank, date: refundDate })}
            >
              {t('bills.credit.refundAction')}
            </button>
          </span>
        </div>
      )}

      {act === 'void' && (
        <div className="bill-void-confirm" role="group" aria-labelledby={`credit-void-${credit.id}`}>
          <p id={`credit-void-${credit.id}`} className="bill-void-question">
            {credit.status === 'draft' ? t('bills.credit.discardQuestion') : t('bills.credit.voidQuestion')}
          </p>
          {askReason && (
            <Field label={t('bills.voidConfirm.reason')} id={`credit-void-reason-${credit.id}`}>
              <input className="field" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
            </Field>
          )}
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger btn--sm"
              disabled={busy}
              onClick={() => void run('void_vendor_credit', why === undefined ? {} : { reason: why })}
            >
              {credit.status === 'draft' ? t('bills.voidConfirm.discardAction') : t('bills.voidConfirm.voidAction')}
            </button>
          </span>
        </div>
      )}

      {act === null && credit.status !== 'void' && (
        <div className="bills-detail-acts">
          {credit.status === 'draft' && (
            <button type="button" className="btn btn--primary btn--sm" disabled={busy || !canPost} onClick={() => void run('post_vendor_credit', {})}>
              {t('bills.post')}
            </button>
          )}
          {credit.status === 'posted' && credit.openMinor > 0 && (
            <>
              <button type="button" className="btn btn--secondary btn--sm" disabled={!canPay} onClick={() => begin('apply')}>
                {t('bills.credit.apply')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" disabled={!canPost} onClick={() => begin('refund')}>
                {t('bills.credit.refund')}
              </button>
            </>
          )}
          <OverflowMenu
            label={t('bills.credit.more')}
            items={[
              {
                key: 'void',
                label: credit.status === 'draft' ? t('bills.discard') : t('bills.void'),
                onSelect: () => begin('void'),
                danger: true,
                disabled: !canPost,
              },
            ]}
          />
        </div>
      )}
    </div>
  );
}
