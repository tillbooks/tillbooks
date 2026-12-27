/**
 * The entry field of a table (the owner's pick of 24.12.2026, «Table»): as high as its line, always there. It stores when it is
 * left or with Enter, which goes on to the next field of its column; Escape puts back what stood there. What cannot be stored
 * stays in the field and says why.
 */
import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';

import { DateField } from '../../../../components/DateField';
import { formatDate } from '../../../../i18n';

export interface Plain {
  /** Its name on the tab (`data-at`), and the column Enter goes on in. */
  at: string;
  col: string;
  label: string;
  width: 'size' | 'code' | 'name' | 'sum';
  numeric?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
}

/** Enter: on to the next field of the column, where there is one. */
export function goOn(from: HTMLInputElement): void {
  const all = Array.from(from.closest('[data-boxes]')?.querySelectorAll<HTMLInputElement>(`input[data-col="${from.dataset.col}"]`) ?? []);
  const next = all[all.indexOf(from) + 1];
  if (next === undefined) from.select();
  else next.focus();
}

/** The field alone: who shows it keeps its text. */
export function Entry({ at, col, label, width, numeric = false, placeholder, autoFocus = false, text, slip, dirty = text !== '', onText, onBlur, onKeyDown }: Plain & { text: string; slip: string | null; /** Something typed stands in it that is not stored: Ctrl+Z is the field's own then. */ dirty?: boolean; onText: (text: string) => void; onBlur?: (e: FocusEvent<HTMLInputElement>) => void; onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void }) {
  const why = useId();
  return (
    <span className="ieu-box" data-width={width}>
      <input
        className="field ieu-box__in"
        type="text"
        autoComplete="off"
        inputMode={numeric ? 'decimal' : undefined}
        aria-label={label}
        aria-invalid={slip !== null || undefined}
        aria-describedby={slip === null || slip === '' ? undefined : why}
        data-at={at}
        data-col={col}
        data-dirty={dirty || undefined}
        placeholder={placeholder}
        // The row was opened to be filled in.
        autoFocus={autoFocus}
        value={text}
        onChange={(e) => onText(e.target.value)}
        // A click takes the whole value, like the Tab key: what is typed next replaces it.
        onMouseDown={(e) => {
          if (document.activeElement === e.currentTarget) return;
          e.preventDefault();
          e.currentTarget.focus();
        }}
        onFocus={(e) => e.target.select()}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />
      {slip === null || slip === '' ? null : (
        <span id={why} role="alert" className="ieu-box__why">
          {slip}
        </span>
      )}
    </span>
  );
}

/** What a field keeps while something is typed: the text, what its writer saw, and why it was not stored. */
/** `stands`: the field is still on the page, so it can say itself why not. */
type Store<S> = (text: string, saw: S, stands: () => boolean) => string | null | Promise<string | null>;
function useTyped<S>(value: string, seen: S, store: Store<S>) {
  const there = useRef(true);
  useEffect(() => {
    there.current = true;
    return () => {
      there.current = false;
    };
  }, []);
  const [draft, setDraft] = useState<string | null>(null);
  const [slip, setSlip] = useState<string | null>(null);
  const now = useRef<{ draft: string | null; saw: S; sent: string | null }>({ draft: null, saw: seen, sent: null });
  const latest = useRef({ value, seen, store });
  latest.current = { value, seen, store };
  const set = (to: string | null) => {
    now.current.draft = to;
    setDraft(to);
  };
  const type = (text: string) => {
    if (now.current.draft === null) now.current.saw = latest.current.seen;
    setSlip(null);
    set(text);
  };
  const back = () => {
    set(null);
    setSlip(null);
  };
  /** Answers whether the field holds nothing wrong any more. */
  const keep = async (): Promise<boolean> => {
    const { draft: text, sent, saw } = now.current;
    // One at a time: what was typed meanwhile goes when the first one is through.
    if (text === null || sent !== null) return true;
    if (text.trim() === latest.current.value) {
      back();
      return true;
    }
    const answer = latest.current.store(text, saw, () => there.current);
    if (answer === null || typeof answer === 'string') {
      if (answer === null) back();
      else setSlip(answer);
      return answer === null;
    }
    now.current.sent = text;
    setSlip(null);
    const no = await answer;
    now.current.sent = null;
    // What stands there now is what the next try has seen.
    now.current.saw = latest.current.seen;
    if (now.current.draft !== text) {
      if (left.current) void keep();
    } else if (no === null) back();
    else setSlip(no);
    return no === null;
  };
  /** The cursor is not in the field. */
  const left = useRef(true);
  return { text: draft ?? value, dirty: draft !== null, slip, type, keep, back, left };
}

/** A stored value as a field. `store` answers why not, or null; `seen` is what goes with the write as what its writer saw. */
export function Box<S>({ value, seen, store, ...plain }: Plain & { value: string; seen: S; store: Store<S> }) {
  const f = useTyped(value, seen, store);
  return (
    <Entry
      {...plain}
      text={f.text}
      slip={f.slip}
      dirty={f.dirty}
      onText={(text) => {
        f.left.current = false;
        f.type(text);
      }}
      onBlur={() => {
        f.left.current = true;
        void f.keep();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          // What cannot be stored keeps the cursor, with all of it marked; what can goes on down its column.
          const el = e.currentTarget;
          void f.keep().then((fine) => {
            if (document.activeElement !== el) return;
            if (fine) goOn(el);
            else el.select();
          });
        } else if (e.key === 'Escape' && f.dirty) {
          e.preventDefault();
          e.stopPropagation();
          const el = e.currentTarget;
          flushSync(f.back);
          el.select();
        }
      }}
    />
  );
}

/** A stored day as a field, with its calendar. */
export function DayBox<S>({ at, label, day, seen, min, store }: { at: string; label: string; day: string; seen: S; min: string; store: Store<S> }) {
  const f = useTyped(formatDate(day), seen, store);
  const why = useId();
  const box = useRef<HTMLSpanElement>(null);
  const field = () => box.current?.querySelector('input') ?? null;
  const keep = () => {
    f.left.current = true;
    return f.keep();
  };
  /** Enter: a day that cannot be stored keeps the cursor, with all of it marked. */
  const done = () =>
    void keep().then((fine) => {
      const el = field();
      if (!fine && document.activeElement === el) el?.select();
    });
  const back = () => {
    flushSync(f.back);
    field()?.select();
  };
  return (
    <span ref={box} className="ieu-box" data-width="day">
      <DateField value={day} min={min} ariaLabel={label} invalid={f.slip !== null} describedBy={f.slip === null ? undefined : why} onChange={() => undefined} typed={{ text: f.text, name: at, onText: f.type, onFocus: () => (f.left.current = false), onBlur: () => void keep(), onDone: done, onBack: f.dirty ? back : undefined }} />
      {f.slip === null ? null : (
        <span id={why} role="alert" className="ieu-box__why">
          {f.slip}
        </span>
      )}
    </span>
  );
}
