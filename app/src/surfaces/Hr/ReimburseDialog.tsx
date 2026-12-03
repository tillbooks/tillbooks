/**
 * sp-pay-studio-bank (D240 US-E02.7, a Fix row): "Rückerstattung vorbereiten" asks for the paying
 * Bankkonto (the shared `Select`, never a native one) and shows the payment preview before it pays.
 *
 * The accounts are the Bankkonten register (`list_bank_accounts`, the ledger account each one books on,
 * which is what `expense_claim_reimburse` takes as `bankAccountId`), a QR-IBAN left out because it only
 * receives money, plus the chart's cash accounts (10xx) no Bankkonto covers. One choice is the default
 * (infer before asking); several wait for the person.
 *
 * `payee_changed` (sp-use-snap-payee) is a question here: the person's contact changed after approval,
 * so a person confirms paying the new contact, with an optional reason (`confirmPayeeChange`).
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { ErrorBanner, Skeleton, refusalText } from '../../components/states';
import { newKey, type Claim } from './model';

const ALERT_DIALOG = 'alertdialog' as const;

interface PayPreview {
  date: string;
  amountMinor: number;
  currency: string;
  payeeContactId: string | null;
}

function parsePayPreview(body: unknown, fallbackCurrency: string): PayPreview | null {
  if (body === null || typeof body !== 'object') return null;
  const b = body as { preview?: Record<string, unknown>; artifact?: Record<string, unknown> };
  if (b.preview === undefined || b.preview === null) return null;
  return {
    date: typeof b.preview.date === 'string' ? b.preview.date : '',
    amountMinor: typeof b.preview.amountMinor === 'number' ? b.preview.amountMinor : 0,
    currency: typeof b.artifact?.currency === 'string' ? b.artifact.currency : fallbackCurrency,
    payeeContactId: typeof b.artifact?.creditorContactId === 'string' ? b.artifact.creditorContactId : null,
  };
}

export interface ReimburseDialogProps {
  claim: Claim;
  onClose: () => void;
  onDone: () => void;
}

export function ReimburseDialog({ claim, onClose, onDone }: ReimburseDialogProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [options, setOptions] = useState<{ value: string; label: string }[] | null>(null);
  const [contacts, setContacts] = useState<Map<string, string>>(new Map());
  const [bankAccountId, setBankAccountId] = useState('');
  const [preview, setPreview] = useState<PayPreview | null>(null);
  const [refusal, setRefusal] = useState<Err | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [askPayee, setAskPayee] = useState(false);
  const [payeeOk, setPayeeOk] = useState(false);
  const [reason, setReason] = useState('');

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void (async () => {
      const [banks, accounts, people] = await Promise.all([
        client.call('list_bank_accounts', { workspaceId }),
        client.call('list_accounts', { workspaceId }),
        client.call('list_contacts', { workspaceId }),
      ]);
      if (!live) return;
      const out: { value: string; label: string }[] = [];
      const covered = new Set<string>();
      if (!isErr(banks.body)) {
        const rows = (banks.body as { bankAccounts?: { name?: string; ledgerAccountId?: string; receiveOnly?: boolean; archived?: boolean }[] }).bankAccounts ?? [];
        for (const b of rows) {
          if (b.archived === true || b.receiveOnly === true || typeof b.ledgerAccountId !== 'string' || covered.has(b.ledgerAccountId)) continue;
          covered.add(b.ledgerAccountId);
          out.push({ value: b.ledgerAccountId, label: b.name ?? b.ledgerAccountId });
        }
      }
      if (!isErr(accounts.body)) {
        const rows = (accounts.body as { accounts?: { id: string; number: string; name: string; archived?: boolean }[] }).accounts ?? [];
        for (const a of rows) {
          if (a.archived === true || covered.has(a.id) || !/^10[0-2]/.test(a.number)) continue;
          out.push({ value: a.id, label: `${a.number} ${a.name}` });
        }
      }
      if (!isErr(people.body)) {
        const rows = (people.body as { contacts?: { id: string; name: string }[] }).contacts ?? [];
        setContacts(new Map(rows.map((c) => [c.id, c.name])));
      }
      setOptions(out);
      const only = out[0];
      if (out.length === 1 && only !== undefined) setBankAccountId(only.value);
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const answers = useCallback(
    () => ({ ...(payeeOk ? { confirmPayeeChange: true, ...(reason.trim() !== '' ? { reason: reason.trim() } : {}) } : {}) }),
    [payeeOk, reason],
  );

  // The payment preview for the chosen account (nothing is paid without confirm).
  useEffect(() => {
    if (workspaceId === null || bankAccountId === '') return;
    let live = true;
    setLoading(true);
    setRefusal(null);
    void client.call('expense_claim_reimburse', { workspaceId, claimId: claim.id, bankAccountId, ...answers(), idempotencyKey: newKey() }).then(({ body }) => {
      if (!live) return;
      setLoading(false);
      if (isErr(body)) {
        setPreview(null);
        setRefusal(body);
        if (body.error === 'payee_changed') setAskPayee(true);
        return;
      }
      setPreview(parsePayPreview(body, claim.currency));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, claim.id, claim.currency, bankAccountId, payeeOk]); // eslint-disable-line react-hooks/exhaustive-deps

  const confirm = useCallback(async () => {
    if (workspaceId === null) return;
    setBusy(true);
    const res = await client.call('expense_claim_reimburse', { workspaceId, claimId: claim.id, bankAccountId, confirm: true, ...answers(), idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(res.body)) {
      setRefusal(res.body);
      return;
    }
    onDone();
  }, [client, workspaceId, claim.id, bankAccountId, answers, onDone]);

  const answerable = refusal !== null && refusal.error === 'payee_changed' && !payeeOk;
  const ready = preview !== null && refusal === null && !loading && bankAccountId !== '';

  return (
    <Modal
      open
      onClose={onClose}
      role={ALERT_DIALOG}
      title={t('spesen.payDialog.title', { title: claim.title })}
      closeLabel={t('spesen.approveDialog.cancel')}
      describedById="hr-pay-body"
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('spesen.approveDialog.cancel')}
          </button>
          <button type="button" className="btn btn--primary" disabled={!ready || busy} onClick={() => void confirm()}>
            {t('spesen.payDialog.confirm')}
          </button>
        </>
      }
    >
      <div id="hr-pay-body" className="hr-dialog">
        {options === null ? (
          <Skeleton rows={1} />
        ) : (
          <Field label={t('spesen.payDialog.account')}>
            <Select
              id="hr-pay-account"
              value={bankAccountId}
              onChange={setBankAccountId}
              placeholder={t('spesen.payDialog.accountChoose')}
              options={options}
              ariaLabel={t('spesen.payDialog.account')}
            />
          </Field>
        )}
        {loading && <Skeleton rows={2} />}
        {refusal !== null && !answerable && <ErrorBanner error={refusal} message={refusalText(t, refusal, { own: 'hr.error' })} />}
        {askPayee && (
          <>
            <p className="hr-line">{t('hr.error.payee_changed')}</p>
            <label className="hr-check">
              <input type="checkbox" checked={payeeOk} onChange={(e) => setPayeeOk(e.target.checked)} />
              {t('spesen.payDialog.payeeConfirm')}
            </label>
            <Field label={t('spesen.approveDialog.reason')}>
              <input className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
          </>
        )}
        {ready && (
          <>
            <p className="hr-line">
              {t('spesen.payDialog.summary', {
                amount: formatMoney(preview.amountMinor, preview.currency),
                date: formatDate(preview.date),
                payee: (preview.payeeContactId !== null ? contacts.get(preview.payeeContactId) : undefined) ?? claim.employeeName ?? '',
              })}
            </p>
            <ConsequenceLine verb="expense_claim_reimburse" />
          </>
        )}
      </div>
    </Modal>
  );
}
