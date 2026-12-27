/**
 * sp-rep-approve-preview (D240 US-E02.7, a Fix row): "Genehmigen & buchen" shows the booking BEFORE it
 * books. Opening the dialog asks `expense_claim_approve` WITHOUT `confirm`, which writes nothing and
 * answers the posting preview (date, legs, total, the payable account, warnings, the payroll lines);
 * only the person's confirm sends `confirm: true`.
 *
 * Two refusals are questions the person can answer here rather than dead ends:
 *  - `claimant_unlinked`: the person has no linked login, so TILL cannot tell whether the approver is the
 *    claimant. A box "Ich bin nicht die Person dieser Abrechnung" (and an optional reason) asks the
 *    engine again with `confirmNotClaimant`.
 *  - `self_approval` under `spesen.self_approval = allow_with_reason` (the engine's hint names
 *    `confirmSelfApproval`): the sole approver confirms approving their own claim, with a reason.
 *    Without that hint the refusal is final and reads as such.
 * Every other refusal is worded through `refusalText`.
 *
 * One idempotency key per act (D153): each preview read and the confirm mint their own key.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { ErrorBanner, Skeleton, refusalText } from '../../components/states';
import { newKey, type Claim } from './model';
import { warningText } from './words';

// The confirm's role, passed as a value the way LandedCosts does (the modal-role guard reads literals).
const ALERT_DIALOG = 'alertdialog' as const;

interface Leg {
  account: string;
  debit: number;
  credit: number;
}
interface Preview {
  date: string;
  totalBaseMinor: number;
  legs: Leg[];
  payableAccountNumber: string | null;
  warnings: { lineId: string; code: string; person: string }[];
  forPayroll: { lineId: string; amountBaseMinor: number }[];
}

function parsePreview(body: unknown): Preview | null {
  const p = body !== null && typeof body === 'object' ? (body as { preview?: unknown }).preview : undefined;
  if (p === null || typeof p !== 'object') return null;
  const r = p as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? (v.filter((x) => x !== null && typeof x === 'object') as Record<string, unknown>[]) : []);
  return {
    date: typeof r.date === 'string' ? r.date : '',
    totalBaseMinor: typeof r.totalBaseMinor === 'number' ? r.totalBaseMinor : 0,
    legs: list(r.lines).map((l) => ({
      account: typeof l.account === 'string' ? l.account : '',
      debit: typeof l.debit === 'number' ? l.debit : 0,
      credit: typeof l.credit === 'number' ? l.credit : 0,
    })),
    payableAccountNumber: typeof r.payableAccountNumber === 'string' ? r.payableAccountNumber : null,
    warnings: list(r.warnings).map((w) => ({ lineId: String(w.lineId ?? ''), code: String(w.code ?? ''), person: String(w.otherEmployeeName ?? '') })),
    forPayroll: list(r.forPayroll).map((f) => ({ lineId: String(f.lineId ?? ''), amountBaseMinor: typeof f.amountBaseMinor === 'number' ? f.amountBaseMinor : 0 })),
  };
}

export interface ApproveDialogProps {
  claim: Claim;
  onClose: () => void;
  /** Called after the claim was approved and booked. */
  onDone: () => void;
}

export function ApproveDialog({ claim, onClose, onDone }: ApproveDialogProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [accounts, setAccounts] = useState<Map<string, string>>(new Map());
  const [preview, setPreview] = useState<Preview | null>(null);
  const [refusal, setRefusal] = useState<Err | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // The two answers the four-eyes check may ask for, and the optional reason that rides with either.
  const [notClaimant, setNotClaimant] = useState(false);
  const [selfApproval, setSelfApproval] = useState(false);
  const [askNotClaimant, setAskNotClaimant] = useState(false);
  const [askSelf, setAskSelf] = useState(false);
  const [reason, setReason] = useState('');

  const answers = useCallback(
    () => ({
      ...(notClaimant ? { confirmNotClaimant: true } : {}),
      ...(selfApproval ? { confirmSelfApproval: true } : {}),
      ...((notClaimant || selfApproval) && reason.trim() !== '' ? { reason: reason.trim() } : {}),
    }),
    [notClaimant, selfApproval, reason],
  );

  const readPreview = useCallback(async () => {
    if (workspaceId === null) return;
    setLoading(true);
    setRefusal(null);
    const res = await client.call('expense_claim_approve', { workspaceId, claimId: claim.id, ...answers(), idempotencyKey: newKey() });
    setLoading(false);
    if (isErr(res.body)) {
      setPreview(null);
      setRefusal(res.body);
      if (res.body.error === 'claimant_unlinked') setAskNotClaimant(true);
      // The self-approval is a question only where the setting allows it: the engine's hint then names it.
      if (res.body.error === 'self_approval' && typeof res.body.hint === 'string' && res.body.hint.includes('confirmSelfApproval')) setAskSelf(true);
      return;
    }
    setPreview(parsePreview(res.body));
  }, [client, workspaceId, claim.id, answers]);

  // The first read on open, and again whenever an answer to the four-eyes question changes.
  useEffect(() => {
    void readPreview();
    // Keyed on the two answers only: the reason rides the confirm, it does not re-read the preview.
  }, [notClaimant, selfApproval]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('list_accounts', { workspaceId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const rows = ((body as { accounts?: { id: string; number: string; name: string }[] }).accounts ?? []);
      setAccounts(new Map(rows.map((a) => [a.id, `${a.number} ${a.name}`])));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const confirm = useCallback(async () => {
    if (workspaceId === null) return;
    setBusy(true);
    const res = await client.call('expense_claim_approve', { workspaceId, claimId: claim.id, confirm: true, ...answers(), idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(res.body)) {
      setRefusal(res.body);
      return;
    }
    onDone();
  }, [client, workspaceId, claim.id, answers, onDone]);

  const lineOf = (lineId: string) => claim.lines.find((l) => l.id === lineId);
  const lineName = (lineId: string) => {
    const l = lineOf(lineId);
    return l === undefined ? '' : `${formatDate(l.expenseDate)}, ${formatMoney(l.amountBaseMinor, claim.currency)}`;
  };
  // A refusal the person answers in this dialog is the question, not an error banner.
  const answerable = refusal !== null && ((refusal.error === 'claimant_unlinked' && !notClaimant) || (refusal.error === 'self_approval' && askSelf && !selfApproval));
  const ready = preview !== null && refusal === null && !loading;

  return (
    <Modal
      open
      onClose={onClose}
      role={ALERT_DIALOG}
      title={t('spesen.approveDialog.title', { title: claim.title })}
      closeLabel={t('spesen.approveDialog.cancel')}
      describedById="hr-approve-body"
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('spesen.approveDialog.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--accent"
            data-money-commit="expense_claim_approve"
            // Critic 25.11 P1: approving your own claim needs your reason (the engine refuses needs_reason).
            disabled={!ready || busy || (selfApproval && reason.trim() === '')}
            onClick={() => void confirm()}
          >
            {t('spesen.approveDialog.confirm')}
          </button>
        </>
      }
    >
      <div id="hr-approve-body" className="hr-dialog">
        {loading && <Skeleton rows={3} />}
        {refusal !== null && !answerable && <ErrorBanner error={refusal} message={refusalText(t, refusal, { own: 'hr.error' })} />}
        {askNotClaimant && (
          <label className="hr-check">
            <input type="checkbox" checked={notClaimant} onChange={(e) => setNotClaimant(e.target.checked)} />
            {t('spesen.approveDialog.notClaimant')}
          </label>
        )}
        {askSelf && (
          <label className="hr-check">
            <input type="checkbox" checked={selfApproval} onChange={(e) => setSelfApproval(e.target.checked)} />
            {t('spesen.approveDialog.selfApproval')}
          </label>
        )}
        {(askNotClaimant || askSelf) && (
          <Field label={t('spesen.approveDialog.reason')}>
            <input className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        )}
        {ready && (
          <>
            <p className="hr-line">
              {t('spesen.approveDialog.date', { date: formatDate(preview.date) })}
              {preview.payableAccountNumber !== null ? ` · ${t('spesen.approveDialog.payable', { account: preview.payableAccountNumber })}` : ''}
            </p>
            <table className="hr-legs">
              <thead>
                <tr>
                  <th scope="col">{t('payroll.preview.account')}</th>
                  <th scope="col" className="t-num">{t('payroll.preview.debit')}</th>
                  <th scope="col" className="t-num">{t('payroll.preview.credit')}</th>
                </tr>
              </thead>
              <tbody>
                {preview.legs.map((leg, i) => (
                  <tr key={`${leg.account}-${i}`}>
                    <td>{accounts.get(leg.account) ?? leg.account}</td>
                    <td className="t-num">{leg.debit > 0 ? formatMoney(leg.debit, claim.currency) : ''}</td>
                    <td className="t-num">{leg.credit > 0 ? formatMoney(leg.credit, claim.currency) : ''}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">{t('hr.claim.total')}</th>
                  <td className="t-num" colSpan={2}>{formatMoney(preview.totalBaseMinor, claim.currency)}</td>
                </tr>
              </tfoot>
            </table>
            {preview.warnings.length > 0 && (
              <ul className="hr-warnings" aria-label={t('spesen.approveDialog.warnings')}>
                {preview.warnings.map((w, i) => (
                  <li key={`${w.lineId}-${w.code}-${i}`}>
                    {lineName(w.lineId) !== '' ? `${lineName(w.lineId)}: ` : ''}
                    {warningText(t, w.code, { person: w.person })}
                  </li>
                ))}
              </ul>
            )}
            {preview.forPayroll.length > 0 && (
              <ul className="hr-warnings" aria-label={t('spesen.approveDialog.payroll')}>
                {preview.forPayroll.map((f) => (
                  <li key={f.lineId}>
                    {t('spesen.approveDialog.payroll')}: {lineOf(f.lineId) !== undefined ? `${formatDate(lineOf(f.lineId)?.expenseDate ?? '')}, ` : ''}
                    {formatMoney(f.amountBaseMinor, claim.currency)}
                  </li>
                ))}
              </ul>
            )}
            <ConsequenceLine verb="expense_claim_approve" />
          </>
        )}
      </div>
    </Modal>
  );
}
