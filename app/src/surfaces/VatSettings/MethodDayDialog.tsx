/**
 * A05 US-A05.9: a new method, a new timing or «not registered» while VAT is booked needs the day it counts from, or the reason why
 * the entry on record was wrong and from where. The engine asks (`vat_method_change_needs_day`, `vat_method_change_undated`) and names the days it
 * takes; a period that is filed leaves only the day, and the other way stands there locked with its reason (the owner's pick 1A, 24.12.2026). The answer goes back with the same save (`methodChange`, `methodCorrection`).
 */

import { useId, useState } from 'react';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { LockGlyph } from '../../components/states/glyphs';
import { formatDate, useT } from '../../i18n';
import { bookToday } from '../../lib/bookDay';
import type { Err } from '../../lib/client';

export type MethodDay = { methodChange: { validFrom: string } } | { methodCorrection: { reason: string; validFrom: string } };
export interface DayQuestion {
  starts: string[];
  /** From where the entry on record may still be put right: 'start', or the first day of a recorded method. Empty: all of it is filed. */
  corrections: string[];
  /** The last filed month (`2026-09`), when the refusal names it. */
  filedThrough: string | null;
}

/** The question in a refusal of `vat_configure`, or null when it is another one. */
export function dayQuestionOf(error: Err): DayQuestion | null {
  if (error.error !== 'vat_method_change_needs_day' && error.error !== 'vat_method_change_undated') return null;
  const { changeStarts, correctionStarts, filedMonths } = error as unknown as { changeStarts?: string[]; correctionStarts?: string[]; filedMonths?: string[] };
  return changeStarts === undefined || changeStarts.length === 0 ? null : { starts: changeStarts, corrections: correctionStarts ?? [], filedThrough: filedMonths?.at(-1) ?? null };
}

const START = 'start';
/** The engine keeps a reason of at most this length (`VAT_DUE_EXTENSION_REASON_MAX`). */
const REASON_MAX = 200;

/** A change is told to the ESTV up to 60 days after the Steuerperiode starts it counts from (MWSTV Art. 79 Abs. 1, Art. 81 Abs. 1). */
const NOTICE_DAYS = 60;
/** The start to propose: the one whose notice still runs, so in January this year's, not the next one's; else the last there is. */
export function proposedStart(starts: readonly string[], today: string): string {
  const earliest = new Date(Date.parse(today) - NOTICE_DAYS * 86_400_000).toISOString().slice(0, 10);
  return starts.find((d) => d >= earliest) ?? starts[starts.length - 1] ?? '';
}

/** The last day of a `YYYY-MM` month. */
const lastDayOf = (month: string): string => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

export function MethodDayDialog({ question, busy, onCancel, onAnswer }: { question: DayQuestion; busy: boolean; onCancel: () => void; onAnswer: (answer: MethodDay) => void }) {
  const t = useT();
  const id = useId();
  const today = bookToday();
  const [wrong, setWrong] = useState(false);
  const [day, setDay] = useState(() => proposedStart(question.starts, today));
  const [reason, setReason] = useState('');
  const [since, setSince] = useState(question.corrections[question.corrections.length - 1] ?? START);
  const locked = question.corrections.length === 0;
  const filed = question.filedThrough === null ? t('vat.methodDay.filed') : t('vat.methodDay.filedThrough', { date: formatDate(lastDayOf(question.filedThrough)) });
  const ready = wrong ? reason.trim() !== '' : day !== '';

  return (
    <Modal
      open
      title={t('vat.methodDay.title')}
      onClose={onCancel}
      closeLabel={t('vat.methodDay.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={onCancel}>
            {t('vat.cancel')}
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy || !ready}
            form={`${id}-form`}
          >
            {t('vat.save')}
          </button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        className="form-stack"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !busy) onAnswer(wrong ? { methodCorrection: { reason: reason.trim(), validFrom: since } } : { methodChange: { validFrom: day } });
        }}
      >
        <div className="vat-method-day-kinds" role="radiogroup" aria-label={t('vat.methodDay.title')}>
          <label className="vat-radio">
            <input type="radio" name={`${id}-kind`} checked={!wrong} onChange={() => setWrong(false)} />
            <span>{t('vat.methodDay.fromDay')}</span>
          </label>
          <span className="vat-method-day-kind">
            <label className={locked ? 'vat-radio vat-radio--locked' : 'vat-radio'}>
              <input type="radio" name={`${id}-kind`} checked={wrong} disabled={locked} onChange={() => setWrong(true)} />
              <span>{t('vat.methodDay.wrong')}</span>
            </label>
            {locked && (
              <Tooltip content={filed}>
                <span className="vat-method-day-lock" role="img" tabIndex={0} aria-label={filed}>
                  <LockGlyph size={16} />
                </span>
              </Tooltip>
            )}
          </span>
        </div>
        {wrong ? (
          <>
            {question.corrections.some((value) => value !== START) && (
              <Field size="date" label={t('vat.methodDay.day')} id={`${id}-since`}>
                <Select
                  id={`${id}-since`}
                  value={since}
                  options={question.corrections.map((value) => ({ value, label: value === START ? t('vat.methodDay.start') : formatDate(value) }))}
                  onChange={setSince}
                />
              </Field>
            )}
            <Field label={t('vat.methodDay.reason')} id={`${id}-reason`}>
              <input id={`${id}-reason`} className="field" maxLength={REASON_MAX} value={reason} onChange={(event) => setReason(event.target.value)} />
            </Field>
          </>
        ) : (
          <Field size="date" label={t('vat.methodDay.day')} id={`${id}-day`}>
            <Select id={`${id}-day`} value={day} options={[...question.starts].reverse().map((value) => ({ value, label: formatDate(value) }))} onChange={setDay} />
          </Field>
        )}
      </form>
    </Modal>
  );
}
