/**
 * D243 R01, a Kassenbuch row opened below itself (layout A and C alike): only what the row does not show (the full
 * Text when the row cut it, Von wem or An wen, Wofür, the Beleg, the Herkunft) in one line, its booking on fixed
 * tracks (Beleg, Soll, arrow, Haben, amount; the account's name once, on hover), a warning when the Kasse stood
 * below zero, and «Stornieren». A storno is the A02 reversing entry (`reverse_entry`, OR 957a): nothing is edited.
 */
import { useLayoutEffect, useRef, useState } from 'react';

import { useI18n, formatMoney } from '../../../i18n';
import { useClient } from '../../../lib/client-context';
import { isErr, type Err } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { refusalText } from '../../../components/states/refusalText';
import { ArrowAnGlyph, WarnTriangleGlyph } from '../../../components/icons';
import { newIdempotencyKey } from '../../Payments/amount';
import type { CashBookRowDto, CashReasonDto } from './model';

/** Where a row came from, in one word: booked here, a payment, a reversal, or another booking. */
export function sourceWord(r: CashBookRowDto): string {
  if (r.reversesEntryId !== null || r.source === 'reversal') return 'reversal';
  if (r.source === 'manual' || r.source === 'payment' || r.source === 'import') return r.source;
  return 'other';
}

export function EntryDetail({
  row,
  currency,
  cashAccount,
  accountNames = {},
  reasons,
  reversed,
  onChanged,
}: {
  row: CashBookRowDto;
  currency: string;
  /** The Kasse's own ledger account number. */
  cashAccount: string | undefined;
  /** Account number to its name: the booking line names each account once. */
  accountNames?: Readonly<Record<string, string>>;
  reasons: readonly CashReasonDto[];
  /** Another row already reverses this one. */
  reversed: boolean;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The full Text only when its row cut it (cognitive load: the open row never repeats the row it opens under).
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [textCut, setTextCut] = useState(false);
  useLayoutEffect(() => {
    const shown = rootRef.current?.closest('tr')?.previousElementSibling?.querySelector<HTMLElement>('.kasse-text__t') ?? null;
    setTextCut(shown !== null && shown.scrollWidth > shown.clientWidth + 1);
  }, [row.entryId]);

  const isIn = row.inMinor > 0;
  const amountMinor = isIn ? row.inMinor : row.outMinor;
  const counter = reasons.find((r) => r.code === row.reasonCode)?.counterAccountNumber ?? null;
  const [soll, haben] = isIn ? [cashAccount, counter] : [counter, cashAccount];
  const canReverse = can(CAP.post) && !reversed && sourceWord(row) === 'manual';

  const reverse = async () => {
    if (workspaceId === null) return;
    setBusy(true);
    const res = await client.call('reverse_entry', { workspaceId, entryId: row.entryId, idempotencyKey: newIdempotencyKey() });
    setBusy(false);
    if (isErr(res.body)) {
      setError(refusalText(t, res.body as Err, { fallback: 'kasse.book.error.generic', fallbackParams: { code: String((res.body as { error?: unknown }).error ?? 'error') } }));
      return;
    }
    setConfirming(false);
    onChanged();
  };

  return (
    <div className="kasse-detail" ref={rootRef}>
      <dl className="kasse-detail__fields">
        {textCut ? (
          <div>
            <dt>{t('kasse.book.col.text')}</dt>
            <dd>{row.text ?? row.purpose ?? ''}</dd>
          </div>
        ) : null}
        {/* The phone row has no Grund column: there the open row names it. */}
        {row.reasonName !== null ? (
          <div className="kasse-detail__ph">
            <dt>{t('kasse.book.reason')}</dt>
            <dd>{row.reasonName}</dd>
          </div>
        ) : null}
        {row.party !== null ? (
          <div>
            <dt>{isIn ? t('kasse.book.partyFrom') : t('kasse.book.partyTo')}</dt>
            <dd>{row.party}</dd>
          </div>
        ) : null}
        {row.purpose !== null && row.text !== null && row.purpose !== row.text ? (
          <div>
            <dt>{t('kasse.book.purpose')}</dt>
            <dd>{row.purpose}</dd>
          </div>
        ) : null}
        <div>
          <dt>{t('kasse.book.detail.beleg')}</dt>
          <dd>{row.eigenbeleg ? t('kasse.book.detail.eigenbeleg') : row.belegFileIds.length > 0 ? t('kasse.book.detail.belege', { n: String(row.belegFileIds.length) }) : t('kasse.book.detail.noBeleg')}</dd>
        </div>
        <div>
          <dt>{t('kasse.book.detail.source')}</dt>
          <dd>{t(`kasse.book.source.${sourceWord(row)}`)}</dd>
        </div>
      </dl>
      {soll != null && haben != null ? (
        <div className="kasse-detail__booking" aria-label={t('kasse.book.detail.booking')}>
          <span className="kasse-detail__dim">{row.belegNumber ?? ''}</span>
          <span className="kasse-detail__acc" title={accountNames[soll] !== undefined ? `${soll} ${accountNames[soll]}` : soll}>
            <span className="t-num">{soll}</span> {accountNames[soll] ?? ''}
          </span>
          <span className="kasse-detail__an" title={t('kasse.book.detail.an')}>
            <ArrowAnGlyph size={14} aria-hidden="true" />
          </span>
          <span className="kasse-detail__acc" title={accountNames[haben] !== undefined ? `${haben} ${accountNames[haben]}` : haben}>
            <span className="t-num">{haben}</span> {accountNames[haben] ?? ''}
          </span>
          <span className="t-num kasse-detail__amt">{formatMoney(amountMinor, currency)}</span>
        </div>
      ) : null}
      {row.balanceMinor < 0 ? (
        <p className="kasse-notice kasse-notice--warn" role="status">
          <WarnTriangleGlyph size={16} aria-hidden="true" /> {t('kasse.book.belowZero', { amount: formatMoney(row.balanceMinor, currency) })}
        </p>
      ) : null}
      {error !== null ? (
        <p className="kasse-notice kasse-notice--error" role="alert">
          {error}
        </p>
      ) : null}
      {canReverse ? (
        <div className="kasse-detail__acts">
          {confirming ? (
            <>
              <button type="button" className="btn btn--danger btn--sm" disabled={busy} onClick={() => void reverse()}>
                {t('kasse.book.reverseConfirm')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirming(false)}>
                {t('kasse.book.reverseCancel')}
              </button>
            </>
          ) : (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirming(true)}>
              {t('kasse.book.reverse')}
            </button>
          )}
        </div>
      ) : reversed ? (
        <p className="kasse-detail__dim">{t('kasse.book.reversed')}</p>
      ) : null}
    </div>
  );
}
