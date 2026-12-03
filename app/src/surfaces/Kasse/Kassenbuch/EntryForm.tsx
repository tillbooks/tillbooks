/**
 * D243 R01, layout A: the entry in ONE line above the Kassenbuch. Richtung as two glyphs (the word on hover),
 * Betrag, Grund (which brings the counter account and the VAT code), from or to whom, what for, the day, and
 * «Buchen», the one brass act. It books through `book_cash_entry`; a warning the engine returns shows on the line
 * under the form. Layout C uses the same form under its «Eintrag» button.
 */
import { forwardRef, useEffect, useMemo, useState, type FormEvent } from 'react';

import { useI18n } from '../../../i18n';
import { useClient } from '../../../lib/client-context';
import { isErr, type Err } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { refusalText } from '../../../components/states/refusalText';
import { Select } from '../../../components/Select';
import { Segmented } from '../../../components/Segmented';
import { DateField } from '../../../components/DateField';
import { Field } from '../../../components/Field';
import { CashInGlyph, CashOutGlyph, WarnTriangleGlyph } from '../../../components/icons';
import { CheckGlyph } from '../../../components/states/glyphs';
import { parseAmountToMinor, newIdempotencyKey } from '../../Payments/amount';
import { todayIso, type CashReasonDto } from './model';

/** The refusals the form names in words; any other shows its code in the generic line. */
const KNOWN_ERRORS: ReadonlySet<string> = new Set(['needs_party', 'cash_would_go_negative', 'vat_code_direction_mismatch', 'needs_eigenbeleg_text', 'needs_account', 'reason_archived', 'period_locked']);

export interface EntryFormProps {
  registerId: string;
  currency: string;
  reasons: readonly CashReasonDto[];
  onBooked: () => void;
}

export const EntryForm = forwardRef<HTMLInputElement, EntryFormProps>(function EntryForm({ registerId, currency, reasons, onBooked }, amountRef) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  // D243 R06 ka-multi-right: a cashier enters cash under cash.enter, without the general posting right.
  const canPost = can(CAP.cashEnter);

  const [direction, setDirection] = useState<'in' | 'out'>('in');
  const [amount, setAmount] = useState('');
  const [reasonCode, setReasonCode] = useState('');
  const [party, setParty] = useState('');
  const [what, setWhat] = useState('');
  const [date, setDate] = useState<string>(todayIso());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);

  const reasonOptions = useMemo(() => reasons.filter((r) => r.direction === direction).map((r) => ({ value: r.code, label: r.name })), [reasons, direction]);
  useEffect(() => {
    if (!reasonOptions.some((o) => o.value === reasonCode)) setReasonCode(reasonOptions[0]?.value ?? '');
  }, [reasonOptions, reasonCode]);

  const amountMinor = parseAmountToMinor(amount);
  const canSubmit = canPost && !busy && amountMinor !== null && amountMinor > 0 && reasonCode !== '' && date !== '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit || workspaceId === null || amountMinor === null) return;
    setBusy(true);
    const res = await client.call('book_cash_entry', {
      workspaceId,
      registerId,
      direction,
      amountMinor,
      date,
      reasonId: reasonCode,
      ...(party.trim() !== '' ? { party: party.trim() } : {}),
      // An Ausgabe says what for (`purpose`, OR 957a's Eigenbeleg); an Einnahme carries the words as its text.
      ...(what.trim() !== '' ? (direction === 'out' ? { purpose: what.trim() } : { text: what.trim() }) : {}),
      idempotencyKey: newIdempotencyKey(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      const code = String((res.body as { error?: unknown }).error ?? 'error');
      setNotice({ kind: 'error', text: refusalText(t, res.body as Err, { own: 'kasse.book.error', known: KNOWN_ERRORS, fallback: 'kasse.book.error.generic', fallbackParams: { code } }) });
      return;
    }
    const warnings = ((res.body as { warnings?: string[] }).warnings ?? []).map((w) => t(`kasse.book.warning.${w}`));
    setNotice(warnings.length > 0 ? { kind: 'warn', text: warnings.join(' ') } : { kind: 'ok', text: t('kasse.book.booked') });
    setAmount('');
    setParty('');
    setWhat('');
    onBooked();
  };

  const partyWord = direction === 'in' ? t('kasse.book.partyFrom') : t('kasse.book.partyTo');
  return (
    <>
      <form className="kasse-entry" onSubmit={(e) => void submit(e)} aria-label={t('kasse.book.form')}>
        <div className="form-row kasse-entry__dir">
          <span className="kasse-entry__l" aria-hidden="true">
            {t('kasse.book.direction')}
          </span>
          <Segmented
            label={t('kasse.book.direction')}
            value={direction}
            onChange={setDirection}
            options={[
              { value: 'in', label: t('kasse.book.in'), icon: <CashInGlyph /> },
              { value: 'out', label: t('kasse.book.out'), icon: <CashOutGlyph /> },
            ]}
          />
        </div>
        <Field label={t('kasse.book.amount')} size="amount" className="kasse-entry__amount">
          <input ref={amountRef} className="field t-num" inputMode="decimal" placeholder={`${currency} 0.00`} value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label={t('kasse.book.reason')} size="short" className="kasse-entry__reason">
          <Select ariaLabel={t('kasse.book.reason')} value={reasonCode} onChange={setReasonCode} options={reasonOptions} placeholder={t('kasse.book.reason')} />
        </Field>
        <Field label={partyWord} className="kasse-entry__wide">
          <input className="field" placeholder={t('kasse.book.partyPlaceholder')} value={party} onChange={(e) => setParty(e.target.value)} />
        </Field>
        <Field label={t('kasse.book.purpose')} className="kasse-entry__wide">
          <input className="field" placeholder={t('kasse.book.purposePlaceholder')} value={what} onChange={(e) => setWhat(e.target.value)} />
        </Field>
        <Field label={t('kasse.book.date')} size="date" className="kasse-entry__date">
          <DateField value={date} onChange={(v) => setDate(v ?? '')} ariaLabel={t('kasse.book.date')} />
        </Field>
        <button type="submit" className="btn btn--primary kasse-entry__go" disabled={!canSubmit}>
          <CheckGlyph aria-hidden="true" /> {t('kasse.book.submit')}
        </button>
      </form>
      {notice !== null ? (
        <p className={`kasse-notice kasse-notice--${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.kind === 'warn' ? <WarnTriangleGlyph size={16} aria-hidden="true" /> : null} {notice.text}
        </p>
      ) : null}
    </>
  );
});
