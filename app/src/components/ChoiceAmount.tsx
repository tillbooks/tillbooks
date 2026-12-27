import { useEffect, useId, useState, type RefObject } from 'react';

import { parseAmountMinor } from '../lib/decimalInput';
import { useStoredOnLeave } from './choiceLeave';
import './ChoiceCell.css';

const readAmount = (text: string): number | null => parseAmountMinor(text.replace(/['’\s]/g, ''));

/** 1'234.50: the figure alone, its currency stands beside it. */
const figure = (minor: number): string => `${String(Math.floor(minor / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'")}.${String(minor % 100).padStart(2, '0')}`;

/**
 * An amount a person types in the list of a `ChoiceCell`: the currency and the figure in one edged box, as the page draws it. Stored with Enter or when
 * the list is left (`choiceLeave.ts`), Escape leaves what stood there; `live` hands every figure on instead, for a choice beside the field that acts on it.
 */
export function ChoiceAmount({ label, currency, start, disabled, live = false, refused = false, onEdit, inputRef, onBad, onDone, onStore }: { label: string; currency: string; start: number | null; disabled: boolean; live?: boolean; /** The host does not take the figure (more than allowed): the same edge as an unreadable one, until something else is typed. */ refused?: boolean; onEdit?: () => void; /** What was typed cannot be read as an amount. */ onBad: (typed: string) => void; /** Left or Enter with a figure that reads, while every figure is handed on (`live`). */ onDone?: () => void; inputRef?: RefObject<HTMLInputElement | null>; onStore: (minor: number) => void }) {
  const [typed, setTyped] = useState(start === null ? '' : figure(start));
  const [bad, setBad] = useState(false);
  const id = useId();
  const done = () => {
    if (typed.trim() === '') return;
    const minor = readAmount(typed);
    if (minor === null || minor < 0 || (live && minor === 0)) {
      setBad(true);
      return onBad(typed.trim());
    }
    if (minor === start) return;
    if (live) onDone?.();
    else onStore(minor);
  };
  const settled = useStoredOnLeave(done);
  const wrong = bad || refused;
  // Refused by the host after it had asked: the cursor is back in the field it is about.
  useEffect(() => {
    if (refused) document.getElementById(id)?.focus();
  }, [refused, id]);
  return (
    <>
      <label className="choice-cell-typed-label" htmlFor={id}>{label}</label>
      <span className="choice-amount" data-invalid={wrong || undefined}>
        <span className="choice-amount-unit">{currency}</span>
        <input
          id={id}
          ref={inputRef}
          className="t-num"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          aria-invalid={wrong || undefined}
          disabled={disabled}
          value={typed}
          onChange={(event) => {
            settled.current = false;
            setBad(false);
            onEdit?.();
            setTyped(event.target.value);
            if (!live) return;
            const minor = readAmount(event.target.value);
            // What cannot be read as an amount is handed on as such, so that no reason stores an older figure.
            onStore(event.target.value.trim() === '' ? -1 : minor !== null && minor > 0 ? minor : Number.NaN);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') { event.preventDefault(); done(); settled.current = true; }
          }}
        />
      </span>
    </>
  );
}
