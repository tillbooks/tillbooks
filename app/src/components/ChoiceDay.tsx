import { useState, useRef } from 'react';

import { formatDateAs, formatPrefsNow, parseDateAs } from '../i18n';
import { DateField } from './DateField';
import { useStoredOnLeave } from './choiceLeave';
import './ChoiceCell.css';

/**
 * A day a person types in the list of a `ChoiceCell`, or picks in the calendar of the same field: the day stands at the
 * right like the amounts. Stored with Enter, with a day picked, or when the list is left (`choiceLeave.ts`). What is no
 * day, or not a day after `after`, is told to the host in words and the field gets the amber edge.
 */
export function ChoiceDay({ label, start, after, disabled, onEdit, onEmpty, onBad, onStore }: { label: string; start: string | null; /** The day must lie after this one. */ after: string; disabled: boolean; /** Something else is typed. */ onEdit?: () => void; /** Emptied, where a day stood. */ onEmpty?: () => void; onBad: (why: 'no_day' | 'too_early', typed: string) => void; onStore: (day: string) => void }) {
  const format = formatPrefsNow().dateFormat;
  const [text, setText] = useState(start === null ? '' : formatDateAs(start, format));
  const [bad, setBad] = useState(false);
  // A day picked in the calendar is typed and done in one go, before the field is drawn again.
  const now = useRef(text);
  const day = (typed: string) => parseDateAs(typed, format) ?? parseDateAs(typed, 'iso');
  const refuse = (why: 'no_day' | 'too_early', typed: string) => {
    setBad(true);
    onBad(why, typed);
  };
  const done = () => {
    const typed = now.current.trim();
    if (typed === '') return onEmpty?.();
    const read = day(typed);
    if (read === null) return refuse('no_day', typed);
    if (read === start) return;
    if (read <= after) return refuse('too_early', typed);
    onStore(read);
  };
  const settled = useStoredOnLeave(done);
  const onDone = () => {
    done();
    settled.current = true;
  };
  return (
    <>
      <span className="choice-cell-typed-label">{label}</span>
      <DateField
        className="choice-day"
        value={day(text) ?? start}
        onChange={() => undefined}
        ariaLabel={label}
        disabled={disabled}
        invalid={bad}
        typed={{
          text,
          name: 'day',
          onText: (next) => {
            settled.current = false;
            now.current = next;
            setBad(false);
            onEdit?.();
            setText(next);
          },
          onFocus: () => undefined,
          onBlur: () => undefined,
          onDone,
          onBack: undefined,
        }}
      />
    </>
  );
}
