/**
 * D243 R01, layout A: the entry in ONE line above the Kassenbuch. Richtung as two glyphs (the word on hover),
 * Betrag, Grund (which brings the counter account and the VAT code), from or to whom, what for, the day, and
 * «Buchen», the one brass act. It books through `book_cash_entry`; a warning the engine returns shows on the line
 * under the form. Layout C uses the same form under its «Eintrag» button.
 */
import { forwardRef, useMemo, useState, type FormEvent } from 'react';

import { useI18n } from '../../../i18n';
import { isErr, type Err } from '../../../lib/client';
import { useOneWrite } from '../useOneWrite';
import { useKept, useKeptForm } from '../../../lib/useKeptForm';
import { useWorkspaceId } from '../../../app/workspace';
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { refusalText } from '../../../components/states/refusalText';
import { Select } from '../../../components/Select';
import { Segmented } from '../../../components/Segmented';
import { DateField } from '../../../components/DateField';
import { Field } from '../../../components/Field';
import { KeptMark, KeptScope, keptHead } from '../../../components/KeptMark';
import { CashInGlyph, CashOutGlyph, WarnTriangleGlyph } from '../../../components/icons';
import { CheckGlyph } from '../../../components/states/glyphs';
import { parseAmountToMinor } from '../../Payments/amount';
import { todayIso, type CashReasonDto } from './model';

/** The refusals the form names in words; any other shows its code in the generic line. */
const KNOWN_ERRORS: ReadonlySet<string> = new Set(['needs_party', 'cash_would_go_negative', 'vat_code_direction_mismatch', 'needs_eigenbeleg_text', 'needs_account', 'reason_archived', 'period_locked', 'day_in_future', 'control_account']);

export interface EntryFormProps {
  registerId: string;
  currency: string;
  reasons: readonly CashReasonDto[];
  onBooked: () => void;
}

export const EntryForm = forwardRef<HTMLInputElement, EntryFormProps>(function EntryForm({ registerId, currency, reasons, onBooked }, amountRef) {
  const { t } = useI18n();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  // D243 R06 ka-multi-right: a cashier enters cash under cash.enter, without the general posting right.
  const canPost = can(CAP.cashEnter);

  // Direction, reason and day stand for the next entry after a booking.
  const kept = useKeptForm(workspaceId, `kasse.entry.new:${registerId}`, { onAct: () => setNotice(null) });
  const [direction, setDirection] = useKept<'in' | 'out'>(kept, 'direction', 'in', { beside: 'stays' });
  const [amount, setAmount] = useKept(kept, 'amount', '');
  const [picked, setPicked] = useKept(kept, 'reason', '', { beside: 'stays' });
  const [party, setParty] = useKept(kept, 'party', '');
  const [what, setWhat] = useKept(kept, 'what', '');
  const [date, setDate] = useKept<string>(kept, 'date', todayIso, { beside: 'stays' });
  const { busy, send } = useOneWrite();
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);

  const reasonOptions = useMemo(() => reasons.filter((r) => r.direction === direction).map((r) => ({ value: r.code, label: r.name })), [reasons, direction]);
  // The person's pick while it is offered, else the first of the direction.
  // A pick of a kept entry that is on neither side has left the list: it stays, and the choice says so.
  const pickLeft = kept.held && picked !== '' && !reasons.some((r) => r.code === picked);
  const reasonCode = pickLeft || reasonOptions.some((o) => o.value === picked) ? picked : (reasonOptions[0]?.value ?? '');

  const amountMinor = parseAmountToMinor(amount);
  const canSubmit = canPost && !busy && amountMinor !== null && amountMinor > 0 && reasonCode !== '' && date !== '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit || workspaceId === null || amountMinor === null) return;
    const res = await send('book_cash_entry', {
      idempotencyKey: kept.key(),
      workspaceId,
      registerId,
      direction,
      amountMinor,
      date,
      reasonId: reasonCode,
      ...(party.trim() !== '' ? { party: party.trim() } : {}),
      // An Ausgabe says what for (`purpose`, OR 957a's Eigenbeleg); an Einnahme carries the words as its text.
      ...(what.trim() !== '' ? (direction === 'out' ? { purpose: what.trim() } : { text: what.trim() }) : {}),
    });
    if (res === null) return;
    if (isErr(res.body)) {
      const code = String((res.body as { error?: unknown }).error ?? 'error');
      // The reason's account is empty on purpose: an association, a cooperative and a foundation have no owner.
      if (code === 'needs_account' && (res.body as { number?: unknown }).number === '') {
        setNotice({ kind: 'error', text: t('kasse.book.error.needs_private_account') });
        return;
      }
      setNotice({ kind: 'error', text: refusalText(t, res.body as Err, { own: 'kasse.book.error', known: KNOWN_ERRORS, fallback: 'kasse.book.error.generic', fallbackParams: { code } }) });
      return;
    }
    const warnings = ((res.body as { warnings?: string[] }).warnings ?? []).map((w) => t(`kasse.book.warning.${w}`));
    setNotice(warnings.length > 0 ? { kind: 'warn', text: warnings.join(' ') } : { kind: 'ok', text: t('kasse.book.booked') });
    onBooked();
  };

  const partyWord = direction === 'in' ? t('kasse.book.partyFrom') : t('kasse.book.partyTo');
  return (
    <>
      <KeptScope form={kept}>
      <form {...kept.mark} className={`kasse-entry${keptHead(kept)}`} onSubmit={(e) => void submit(e)} aria-label={t('kasse.book.form')}>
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
          <Select ariaLabel={t('kasse.book.reason')} value={reasonCode} onChange={setPicked} options={reasonOptions} placeholder={t('kasse.book.reason')} />
        </Field>
        <Field label={partyWord} className="kasse-entry__wide">
          <input className="field" placeholder={t('kasse.book.partyPlaceholder')} value={party} onChange={(e) => setParty(e.target.value)} />
        </Field>
        <Field label={t('kasse.book.purpose')} className="kasse-entry__wide">
          <input className="field" placeholder={t('kasse.book.purposePlaceholder')} value={what} onChange={(e) => setWhat(e.target.value)} />
        </Field>
        <Field label={t('kasse.book.date')} size="date" className="kasse-entry__date">
          <DateField draft value={date} onChange={(v) => setDate(v ?? '')} ariaLabel={t('kasse.book.date')} />
        </Field>
        <KeptMark form={kept} />
        <button type="submit" className="btn btn--primary kasse-entry__go" disabled={!canSubmit}>
          <CheckGlyph aria-hidden="true" /> {t('kasse.book.submit')}
        </button>
      </form>
      </KeptScope>
      {notice !== null ? (
        <p className={`kasse-notice kasse-notice--${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.kind === 'warn' ? <WarnTriangleGlyph size={16} aria-hidden="true" /> : null} {notice.text}
        </p>
      ) : null}
    </>
  );
});
