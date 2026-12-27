/**
 * D342 point 6 (bills-nobill): something to pay that no supplier billed, a tax, a deposit, a private draw. It is booked
 * against 2000 and stands in the list to pay at once. Opened from the page head while `creditor_payments.without_bill` is on.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useKeptForm } from '../../lib/useKeptForm';
import { useT } from '../../i18n';
import { AccountCombobox, type AccountLike } from '../../components/AccountCombobox';
import { DateField } from '../../components/DateField';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { ErrorBanner, refusalText } from '../../components/states';
import { focusFirstInvalid } from '../../components/useFocusTrap';
import { parseAmountToMinor, RESERVED_ACCOUNT_NUMBERS, todayIso } from '../Bills/model';
import { useLookups } from '../Bills/useLookups';
import { useNewOwnFields } from '../Customization/NewOwnFields';

const PAYS_ONTO = new Set(['expense', 'asset', 'liability', 'equity']);

/** What was typed as a reference: an RF or QR reference by its own form, anything else is a text for the payee. */
export function referenceFields(typed: string, purpose: string): Record<string, string> {
  const compact = typed.replace(/\s+/g, '').toUpperCase();
  if (/^RF\d{2}[0-9A-Z]{1,21}$/.test(compact)) return { paymentReferenceKind: 'scor', paymentReference: compact };
  if (/^\d{27}$/.test(compact)) return { paymentReferenceKind: 'qrr', paymentReference: compact };
  return { paymentReferenceKind: 'none', paymentMessage: typed.trim() === '' ? purpose.trim().slice(0, 140) : typed.trim() };
}

export function WithoutBillForm({ workspaceId, onClose, onSaved }: { workspaceId: string; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const client = useClient();
  const { lookups } = useLookups(workspaceId);
  const [accounts, setAccounts] = useState<AccountLike[]>([]);
  const [vendorId, setVendorId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('');
  const [date, setDate] = useState(todayIso());
  const [dueDate, setDueDate] = useState(todayIso());
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  // It is stored as a supplier bill, so it asks for the own fields of one, like the bill's own form.
  const kept = useKeptForm(workspaceId, 'creditorPayments.withoutBill', { on: false });
  const own = useNewOwnFields(workspaceId, 'vendor_bill', kept);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const [invalidTick, setInvalidTick] = useState(0);
  useEffect(() => {
    if (invalidTick > 0 && fieldsRef.current !== null) focusFirstInvalid(fieldsRef.current);
  }, [invalidTick]);

  useEffect(() => {
    let live = true;
    void client.call('list_accounts', { workspaceId }).then((response) => {
      const raw = isErr(response.body) ? [] : (response.body as { accounts?: unknown }).accounts;
      if (!live || !Array.isArray(raw)) return;
      setAccounts(
        (raw as { id: string; number: string; name: string; type: string; archived?: boolean }[]).filter(
          (a) => a.archived !== true && PAYS_ONTO.has(a.type) && !(RESERVED_ACCOUNT_NUMBERS as readonly string[]).includes(a.number),
        ),
      );
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  // The company's own money accounts are no debt: moving money between them is a transfer.
  const offered = useMemo(() => accounts.filter((a) => !lookups.bankLedgers.some((b) => b.id === a.id)), [accounts, lookups.bankLedgers]);

  const amountMinor = parseAmountToMinor(amount);
  const missing = (
    [
      [vendorId !== '', 'pay.noBill.payee'],
      [title.trim() !== '', 'pay.noBill.purpose'],
      [accountId !== '', 'pay.noBill.account'],
      [amountMinor !== null && amountMinor > 0, 'pay.noBill.amount'],
      [date !== '', 'pay.noBill.date'],
      [dueDate !== '', 'pay.noBill.due'],
    ] as const
  ).find(([given]) => !given)?.[1];
  const complete = missing === undefined;
  // One question, one key: a changed field is a new booking, the same one sent twice is not.
  const input = {
    vendorId,
    withoutBill: true,
    title: title.trim(),
    billDate: date,
    dueDate,
    amountMinor,
    ...(currency === '' ? {} : { currency }),
    expenseAccountId: accountId,
    ...referenceFields(reference, title),
    ...own.send(),
  };
  const asked = JSON.stringify(input);
  const idempotencyKey = useMemo(() => (asked === '' ? '' : crypto.randomUUID()), [asked]);

  // Above the company's approval limit a second person books it: it is kept as a draft for them.
  const second = failure?.error === 'needs_approval';

  const save = async () => {
    if (!complete) return;
    if (!own.ready()) return setInvalidTick((n) => n + 1);
    setBusy(true);
    setFailure(null);
    const response = await client.call(second ? 'create_vendor_bill' : 'record_expense', { workspaceId, ...input, idempotencyKey });
    setBusy(false);
    if (isErr(response.body)) {
      if (own.refused(response.body)) return setInvalidTick((n) => n + 1);
      setFailure(response.body);
      return;
    }
    onSaved();
  };

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('pay.noBill.title')}
      closeLabel={t('pay.noBill.close')}
      footer={
        <button type="button" className="btn btn--primary" disabled={busy || !complete} title={missing === undefined ? undefined : t('pay.noBill.missing', { field: t(missing) })} onClick={() => void save()}>
          {t(second ? 'pay.noBill.draft' : 'pay.noBill.book')}
        </button>
      }
    >
      {failure !== null && <ErrorBanner error={failure} message={second ? t('pay.noBill.needsApproval') : refusalText(t, failure)} />}
      <div className="form-stack" ref={fieldsRef}>
        <Field label={t('pay.noBill.payee')}>
          <Select value={vendorId} onChange={setVendorId} placeholder={t('pay.noBill.choosePayee')} options={lookups.vendors.map((v) => ({ value: v.id, label: v.name }))} ariaLabel={t('pay.noBill.payee')} />
        </Field>
        <Field label={t('pay.noBill.purpose')} id="no-bill-purpose">
          <input className="field" value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} />
        </Field>
        {own.belowName}
        <Field label={t('pay.noBill.account')}>
          <AccountCombobox inputClassName="field" placeholder={t('pay.noBill.chooseAccount')} ariaLabel={t('pay.noBill.account')} accounts={offered} value={accountId} onChange={setAccountId} />
        </Field>
        <div className="pay-cp-pair">
        <Field label={t('pay.noBill.amount')} id="no-bill-amount">
          <input className="field t-num" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
        </Field>
        {lookups.otherCurrencies.length > 0 && (
          <Field label={t('pay.noBill.currency')}>
            <Select
              value={currency === '' ? lookups.baseCurrency : currency}
              onChange={(next) => setCurrency(next === lookups.baseCurrency ? '' : next)}
              options={[lookups.baseCurrency, ...lookups.otherCurrencies].map((c) => ({ value: c, label: c }))}
              ariaLabel={t('pay.noBill.currency')}
            />
          </Field>
        )}
        </div>
        <div className="pay-cp-pair">
        <Field label={t('pay.noBill.date')} id="no-bill-date">
          <DateField draft value={date || null} onChange={(iso) => setDate(iso ?? '')} />
        </Field>
        <Field label={t('pay.noBill.due')} id="no-bill-due">
          <DateField draft value={dueDate || null} onChange={(iso) => setDueDate(iso ?? '')} />
        </Field>
        </div>
        <Field label={t('pay.noBill.reference')} id="no-bill-reference">
          <input className="field" value={reference} maxLength={140} onChange={(event) => setReference(event.target.value)} />
        </Field>
        {own.group}
      </div>
    </DetailDrawer>
  );
}
