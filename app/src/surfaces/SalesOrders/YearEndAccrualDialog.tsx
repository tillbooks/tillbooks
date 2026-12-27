/**
 * D235 W1 (D03 US-D03.34, row acct-accrual; owner decision 24.11.2026): the year-end Abgrenzung of goods delivered and
 * not yet invoiced, on the Aufträge page. Shown only under `sales_orders.year_end_accrual = propose`. It reads
 * `sales_order_year_end_accruals` for a closing date and lets a person draft each proposal through A38's own
 * `accrual_create` (the ready input the engine answers). The draft is posted on the Abgrenzungen screen; nothing
 * here posts. The recurring year-end proposal has no Studio surface of its own to share (it is A12's read only).
 */
import { useCallback, useEffect, useState } from 'react';

import { useT, formatMoney } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner } from '../../components/states';
import { Tooltip } from '../../components/Tooltip';
import { VOCABULARY } from '../../components/icons';
import { bookThisYear } from '../../lib/bookDay';

export interface YearEndProposal {
  salesOrderId: string;
  orderNumber: string;
  balanceAccount: string;
  contraAccount: string;
  amountMinor: number;
  accrualId: string | null;
  /** The draft or posted accrual of this order and period at another amount (critic r3 MINOR 4, r4 MAJOR 2). */
  staleAccrual?: { id: string; amountMinor: number } | null;
  /** The live accrual of this order and period, whatever its amount; then no second one is offered. */
  existingAccrual?: { id: string; amountMinor: number; status: 'draft' | 'posted' } | null;
  /** Null when an accrual for this order and period already exists. */
  accrualCreate: Record<string, unknown> | null;
}

/** The last closing date before `today`: 31.12. of the previous year. */
export function defaultClosingDate(today: Date = new Date()): string {
  return `${bookThisYear(today) - 1}-12-31`;
}

export function parseProposals(body: unknown): YearEndProposal[] {
  const list = body !== null && typeof body === 'object' ? (body as { proposals?: unknown }).proposals : undefined;
  return Array.isArray(list) ? (list as YearEndProposal[]) : [];
}

export interface YearEndAccrualDialogProps {
  workspaceId: string;
  currency: string;
  canDraft: boolean;
  onClose: () => void;
  errorText: (error: Err) => string;
}

export function YearEndAccrualDialog({ workspaceId, currency, canDraft, onClose, errorText }: YearEndAccrualDialogProps) {
  const t = useT();
  const client = useClient();
  const [closingDate, setClosingDate] = useState<string | null>(defaultClosingDate());
  const [proposals, setProposals] = useState<YearEndProposal[] | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (closingDate === null) return;
    setError(null);
    const res = await client.call('sales_order_year_end_accruals', { workspaceId, closingDate });
    if (isErr(res.body)) {
      setError(res.body);
      setProposals([]);
      return;
    }
    setProposals(parseProposals(res.body));
  }, [client, workspaceId, closingDate]);

  useEffect(() => {
    void load();
  }, [load]);

  const draft = async (p: YearEndProposal) => {
    setBusy(p.salesOrderId);
    if (p.accrualCreate === null) return;
    const res = await client.call('accrual_create', { workspaceId, ...p.accrualCreate });
    setBusy(null);
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    await load();
  };

  return (
    <Modal open onClose={onClose} title={t('so.accrual.title')} closeLabel={t('so.drawer.close')}>
      {error !== null && <ErrorBanner message={errorText(error)} />}
      <Field label={t('so.accrual.closingDate')}>
        <DateField draft value={closingDate} onChange={setClosingDate} ariaLabel={t('so.accrual.closingDate')} />
      </Field>
      {proposals !== null && proposals.length === 0 && error === null && <p className="so-dim">{t('so.accrual.none')}</p>}
      {proposals !== null && proposals.length > 0 && (
        <table className="so-accrual">
          <thead>
            <tr>
              <th scope="col">{t('so.field.number')}</th>
              <th scope="col">{t('so.accrual.accounts')}</th>
              <th scope="col" className="t-num">
                {t('so.field.amount')}
              </th>
              <th scope="col">
                <span className="visually-hidden">{t('so.accrual.draft')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {proposals.map((p) => (
              <tr key={`${p.salesOrderId}:${p.contraAccount}`}>
                <td className="t-num">{p.orderNumber}</td>
                <td className="t-num">{`${p.balanceAccount} / ${p.contraAccount}`}</td>
                <td className="t-num">{formatMoney(p.amountMinor, currency)}</td>
                <td>
                  {p.staleAccrual != null && p.accrualId === null && (
                    <StaleMark
                      label={t(p.existingAccrual?.status === 'posted' ? 'so.accrual.stalePosted' : 'so.accrual.stale', {
                        amount: formatMoney(p.staleAccrual.amountMinor, currency),
                      })}
                    />
                  )}
                  {p.accrualId !== null ? (
                    <span className="so-dim">{t('so.accrual.drafted')}</span>
                  ) : canDraft && p.accrualCreate !== null ? (
                    <IconButton icon="add" small name={t('so.accrual.draft')} context={p.orderNumber} disabled={busy !== null} onClick={() => void draft(p)} />
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}

/** A draft at another amount than the proposal: an icon, its words on hover or focus (D235 critic r3 MINOR 4). */
function StaleMark({ label }: { label: string }) {
  const Glyph = VOCABULARY.flag.glyph;
  return (
    <Tooltip content={label}>
      <span className="so-accrual-stale" role="img" tabIndex={0} aria-label={label} data-testid="accrual-stale">
        <Glyph size={16} />
      </span>
    </Tooltip>
  );
}
