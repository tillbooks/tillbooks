/**
 * The step «Belege» (G22 §11.5): the booked bank lines of the month without a receipt, and a file for each right in its
 * row. It counts and attaches with the verbs of the Bank page; which lines ask for a receipt is the engine's word
 * (`list_bank_inbox`, facet `no_receipt`), the same that counts the step.
 */
import { useCallback, useRef, useState } from 'react';

import { ReceiptMark } from '../../components/Buchungszeile/ReceiptMark';
import { LockGlyph } from '../../components/states/glyphs';
import { Tooltip } from '../../components/Tooltip';
import { SignedAmount } from '../../components/SignedAmount';
import { ErrorBanner, Skeleton } from '../../components/states';
import { useT } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { isBookAgainRefusal, isReceiptAssignedRefusal } from '../../lib/receiptHolders';
import { detailOf, partyOf } from '../Bank/lookups';
import { lineDate, parseInbox, type BankInboxLine } from '../Bank/model';
import { useAttachReceipt } from '../Bank/useAttachReceipt';
import type { StepProps } from './acts';
import { dayMonth, OpenLink } from './parts';
import { Records } from './Records';
import { isRefusal, STEP_ROWS, useRead } from './Steps';

const BROKEN: Err = { ok: false, error: 'unexpected_error' } as Err;
/** What the Bank page takes as a receipt. */
const RECEIPTS = 'application/pdf,image/*';
/** A file another booking holds is confirmed on the Bank page, which shows that booking. */
const wordsOf = (e: Err): string => (isBookAgainRefusal(e) || isReceiptAssignedRefusal(e) ? 'elsewhere' : e.error === 'file_too_large' ? 'tooLarge' : 'failed');

export function ReceiptsStep({ workspaceId, view, step, here, acts }: StepProps) {
  const t = useT();
  const client = useClient();
  const receipts = useAttachReceipt(workspaceId);
  const picker = useRef<HTMLInputElement>(null);
  const wanted = useRef<BankInboxLine | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const { periodStart: from, periodEnd: to } = view;
  const read = useCallback(async () => {
    const { body } = await client.call('list_bank_inbox', { workspaceId, facet: 'no_receipt', from, to, limit: STEP_ROWS });
    return isErr(body) ? body : (parseInbox(body)?.lines ?? BROKEN);
  }, [client, workspaceId, from, to]);
  const { state, reload } = useRead<BankInboxLine[]>(read, isRefusal);

  const attach = async (file: File) => {
    const line = wanted.current;
    if (line === null) return;
    setRefused(null);
    const answer = await receipts.attach(line.bankTxnId, file);
    if (answer !== null) return setRefused(t(`closing.receipts.refused.${wordsOf(answer)}`, { party: partyOf(t, line) }));
    await reload();
    acts.changed(t('closing.receipts.attached', { party: partyOf(t, line) }));
  };

  return (
    <>
      {step.state === 'open' && state.status === 'loading' && <Skeleton rows={3} height={18} />}
      {state.status === 'error' && <ErrorBanner error={state.error} onRetry={() => void reload()} />}
      {refused !== null && (
        <p role="alert" className="clo-refused">
          {refused}
        </p>
      )}
      {state.status === 'ok' && state.value.length > 0 && (
        <Records<BankInboxLine>
          id="closing-receipts"
          caption={t('closing.step.receipts')}
          rows={state.value}
          rowKey={(l) => l.bankTxnId}
          columns={[
            { key: 'date', label: t('closing.rec.date'), kind: 'date', spare: true, value: lineDate, render: (l) => { const day = lineDate(l); return day === null ? '' : dayMonth(day); } },
            { key: 'party', label: t('closing.rec.party'), kind: 'text', value: (l) => partyOf(t, l), render: (l) => <span className="clo-cut clo-cut--name" title={partyOf(t, l)} data-line={l.bankTxnId}>{partyOf(t, l)}</span> },
            { key: 'text', label: t('closing.rec.text'), kind: 'text', wide: true, fill: true, under: true, spare: true, value: detailOf, render: (l) => <span className="clo-dim" title={detailOf(l)}>{detailOf(l)}</span> },
            { key: 'amount', label: t('closing.rec.amount'), kind: 'amount', numeric: true, value: (l) => ({ minor: l.amountMinor, currency: l.currency }), render: (l) => <SignedAmount minor={l.amountMinor} currency={l.currency} showCurrency={l.currency !== view.baseCurrency} spaced /> },
          ]}
          act={{
            label: t('closing.rec.act'),
            render: (l) => (
              // The page Bank's own mark of a missing receipt; without the right it is a mark behind the padlock.
              <span className="clo-booking">
              {!receipts.canAttach && (
                <Tooltip content={t('closing.receipts.needsRight')}>
                  <span className="clo-an" tabIndex={0} role="img" aria-label={t('closing.receipts.needsRight')}>
                    <LockGlyph size={16} />
                  </span>
                </Tooltip>
              )}
              <ReceiptMark
                state={{ kind: 'missing' }}
                onAttach={
                  !receipts.canAttach || receipts.busyLine !== null
                    ? null
                    : () => {
                        wanted.current = l;
                        picker.current?.click();
                      }
                }
              />
              </span>
            ),
          }}
        />
      )}
      <input
        ref={picker}
        type="file"
        hidden
        accept={RECEIPTS}
        data-testid="receipt-file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file !== undefined) void attach(file);
        }}
      />
      <div className="clo-acts">
        <OpenLink to={`/bank?tab=booked&facet=noreceipt&from=${from}&to=${to}`} back={here}>
          {t('closing.open.bank')}
        </OpenLink>
      </div>
    </>
  );
}
