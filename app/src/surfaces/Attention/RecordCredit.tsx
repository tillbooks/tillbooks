/**
 * US-A21.6 (D233, row match-studio): "Zahlungseingang erfassen", the Studio place of `record_incoming_credit`.
 *
 * A hand-typed incoming credit (Bankkonto, Betrag, Valuta, Referenz, Zahler) lands in the Pendenzen queue
 * `qr_match` and is scored there as every credit is. It is the icon in the Pendenzen header, so an empty queue
 * still offers it (the spec's empty state). A camt credit is never typed here: it arrives on the bank line (A39).
 * The entry needs `pay` (the verb's A24 gate); without it the icon is shown disabled with its reason, never hidden.
 * A refusal (an unregistered Bankkonto, a QR reference with a wrong check digit) says why inside the dialog and
 * writes nothing.
 */
import { useEffect, useMemo, useState } from 'react';

import { useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { refusalText } from '../../components/states';
import { parseAmountToMinor } from '../Payments/amount';
import { bookToday } from '../../lib/bookDay';

interface BankAccountOption {
  id: string;
  name: string;
  iban: string | null;
  currency: string;
}

let seq = 0;

export function RecordCredit({ onRecorded }: { onRecorded: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const allowed = can('pay');
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<BankAccountOption[]>([]);
  const [bankAccountId, setBankAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [valueDate, setValueDate] = useState(() => bookToday());
  const [reference, setReference] = useState('');
  const [payerName, setPayerName] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);
  // One key per typed credit: a double click converges on one queue row (§4 rule 6).
  const [key, setKey] = useState(() => `credit-${Date.now().toString(36)}-${(seq += 1)}`);

  useEffect(() => {
    if (!open || workspaceId === null) return undefined;
    let live = true;
    void client.call('list_bank_accounts', { workspaceId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const list = ((body as { bankAccounts?: BankAccountOption[] }).bankAccounts ?? []).filter((a) => a !== null);
      setAccounts(list);
      if (list.length === 1 && list[0] !== undefined) setBankAccountId((id) => (id === '' ? list[0]!.id : id));
    });
    return () => {
      live = false;
    };
  }, [open, client, workspaceId]);

  const options = useMemo(() => accounts.map((a) => ({ value: a.id, label: a.iban === null ? a.name : `${a.name} ${a.iban}` })), [accounts]);
  const amountMinor = parseAmountToMinor(amount);
  const ready = bankAccountId !== '' && amountMinor !== null && amountMinor > 0 && valueDate !== '';

  const close = () => {
    setOpen(false);
    setError(null);
  };

  const submit = async () => {
    if (!ready || workspaceId === null || amountMinor === null) return;
    setSaving(true);
    setError(null);
    const account = accounts.find((a) => a.id === bankAccountId);
    const { body } = await client.call('record_incoming_credit', {
      workspaceId,
      bankAccountId,
      amountMinor,
      valueDate,
      ...(reference.trim() === '' ? {} : { reference: reference.trim() }),
      ...(payerName.trim() === '' ? {} : { payerName: payerName.trim() }),
      ...(account === undefined ? {} : { currency: account.currency }),
      idempotencyKey: key,
    });
    setSaving(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    setAmount('');
    setReference('');
    setPayerName('');
    setKey(`credit-${Date.now().toString(36)}-${(seq += 1)}`);
    setOpen(false);
    onRecorded();
  };

  return (
    <>
      <IconButton
        icon="add"
        small
        name={t('attention.recordCredit.title')}
        context={allowed ? t('attention.recordCredit.title') : t('attention.recordCredit.noRight')}
        disabled={!allowed}
        onClick={() => setOpen(true)}
      />
      <Modal
        open={open}
        onClose={close}
        title={t('attention.recordCredit.title')}
        closeLabel={t('attention.recordCredit.close')}
        footer={
          <button type="button" className="btn btn--primary" disabled={!ready || saving} onClick={() => void submit()}>
            {t('attention.recordCredit.save')}
          </button>
        }
      >
        <Field label={t('attention.recordCredit.bankAccount')}>
          <Select value={bankAccountId} onChange={setBankAccountId} options={options} placeholder={t('attention.recordCredit.pick')} />
        </Field>
        <Field label={t('attention.recordCredit.amount')}>
          <input className="field" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
        </Field>
        <Field label={t('attention.recordCredit.valueDate')}>
          <DateField value={valueDate} onChange={(iso) => setValueDate(iso ?? '')} ariaLabel={t('attention.recordCredit.valueDate')} />
        </Field>
        <Field label={t('attention.recordCredit.reference')}>
          <input className="field" value={reference} onChange={(event) => setReference(event.target.value)} />
        </Field>
        <Field label={t('attention.recordCredit.payer')}>
          <input className="field" value={payerName} onChange={(event) => setPayerName(event.target.value)} />
        </Field>
        {error !== null && (
          <p className="status-line status-error" role="alert">
            {refusalText(t, error, { own: 'attention.recordCredit.refusal' })}
          </p>
        )}
      </Modal>
    </>
  );
}
