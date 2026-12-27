/**
 * D195: the shared DateField. A date is typed as text in the person's format (`appearance.date_format`:
 * `31.12.2026`, `2026-12-31` or `12/31/2026`) and handed on as ISO (`YYYY-MM-DD`), the shape every verb takes.
 *
 * WHY NOT `<input type="date">` ALONE. The native field shows the BROWSER's locale (a US macOS shows
 * `mm/dd/yyyy` to a Swiss person), it cannot be told which format to use, and an empty one renders a mask that
 * reads like a value. The text field shows exactly the person's format, and an empty one shows its placeholder,
 * never today.
 *
 * THE CALENDAR (D216 W7, `appearance.calendar`, `studio` default) is the Studio's own popover (`DateCalendar`),
 * the same in the Mac app's WKWebView and every browser. `native` keeps D195's browser picker: a hidden
 * `type="date"` beside the text, opened with `showPicker()`. A click on the calendar glyph inside the field
 * opens either, and so does Alt+ArrowDown in the text (the native date field's own key), so the glyph needs no
 * button of its own: it is not one of the vocabulary's glyphs (DESIGN.md "Icon vocabulary"), and a pointer-only
 * shortcut beside a keyboard one is not a hidden control.
 *
 * A typed date is read when the field is left or on Enter. Text that is not a real date in the chosen format
 * stays as typed, marked invalid with the format in words; nothing is guessed. An emptied field is "no date".
 * `2026-12-31` is read in every format, because it can mean one day only (a pasted date).
 *
 * IN A FORM (`draft`). A form's button acts on what stands in its fields. So there a day is handed on the moment it is
 * whole (the button is ready before the field is left), and a field left with text that is no day hands on "none": a
 * posting can never take the day that stood there before. Half a day is never handed on. A page that loads, filters or
 * stores on a change leaves `draft` off: it hears of a day once the field is left, and of an unreadable one not at all.
 * A `<form>` is not sent while a draft's text is no day, or a day outside `min` and `max`.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type Ref } from 'react';

import { useT, formatDateAs, formatPrefsNow, parseDateAs, type DateFormat } from '../i18n';
import { CalendarGlyph } from './icons';
import { DateCalendar } from './DateCalendar';
import { usePref } from '../lib/prefs';
import './DateField.css';

/** A host that keeps the typed text itself, from the first key: what is typed is never known to the field alone. */
export interface TypedDate {
  /** What the field shows, in the person's format. */
  text: string;
  /** The field's name on its page (`data-field`). */
  name: string;
  readOnly?: boolean;
  onText: (text: string) => void;
  onFocus: () => void;
  /** The cursor left the field; not told when it went into the field's own calendar. */
  onBlur: (e: FocusEvent<HTMLInputElement>) => void;
  /** Enter, or a day picked in the calendar: the text is meant as it stands. */
  onDone: () => void;
  /** Escape takes back what was typed; undefined while there is nothing to take back. */
  onBack: (() => void) | undefined;
}

export interface DateFieldProps {
  /** The date as ISO (`2026-12-31`), or null for none. */
  value: string | null;
  onChange: (iso: string | null) => void;
  /** The accessible name ("Von"); a visible label stays the host's. */
  ariaLabel?: string;
  /** What an empty field says in place of the date format, where empty has a meaning of its own. */
  placeholder?: string;
  id?: string;
  /** The calendar's bounds, ISO. */
  min?: string | null;
  max?: string | null;
  /** The host's own invalid state (an inverted range), on top of an unreadable date. */
  invalid?: boolean;
  /** Element ids that describe the field (the host's reason). */
  describedBy?: string;
  className?: string;
  disabled?: boolean;
  /** Pin the format (a suite); the person's `appearance.date_format` otherwise. */
  format?: DateFormat;
  /** Pin the calendar (a suite); the person's `appearance.calendar` otherwise (D216 W7). */
  calendar?: 'studio' | 'native';
  /**
   * D315: the date is stored when it is left, also when the field goes away with its card before the browser says it was
   * left; Escape puts the stored one back. While somebody types, a value from outside waits; `required`, an emptied field
   * shows the stored day again. Off, a field that goes away keeps nothing.
   */
  storesOnLeave?: boolean;
  /** The host keeps the text, reads it and says what is wrong with it; `value` then only opens the calendar on its day. */
  typed?: TypedDate;
  /** The field of a form whose button acts later: a whole day is handed on while typing, a field left without a day as none. */
  draft?: boolean;
  required?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  title?: string;
  /** The text input, for a host that moves the focus here. */
  inputRef?: Ref<HTMLInputElement>;
  /** `Field` names its hint, its error and the invalid state in these two. */
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}

/** The day a text names: in the person's format, or as ISO, which can mean one day only. */
export function readDay(text: string, format: DateFormat): string | null {
  return parseDateAs(text, format) ?? parseDateAs(text, 'iso');
}

/** Opens the browser's own date picker on a `type="date"` input, where it can. */
function openPicker(input: HTMLInputElement | null): void {
  if (input === null) return;
  const withPicker = input as HTMLInputElement & { showPicker?: () => void };
  try {
    if (typeof withPicker.showPicker === 'function') {
      withPicker.showPicker();
      return;
    }
  } catch {
    // A browser that refuses (no user activation, an old engine) falls through to focus and click.
  }
  input.focus();
  input.click();
}

export function DateField({
  value,
  onChange,
  ariaLabel,
  id,
  min = null,
  max = null,
  invalid = false,
  describedBy,
  className,
  disabled = false,
  format,
  calendar,
  placeholder,
  storesOnLeave = false,
  draft = false,
  typed,
  required = false,
  readOnly = false,
  autoFocus = false,
  title,
  inputRef,
  'aria-describedby': fieldDescribedBy,
  'aria-invalid': fieldInvalid = false,
}: DateFieldProps) {
  const t = useT();
  const [calendarPref] = usePref<string>('appearance.calendar');
  const studio = (calendar ?? (calendarPref === 'native' ? 'native' : 'studio')) === 'studio';
  const [calOpen, setCalOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const textRef = useRef<HTMLInputElement | null>(null);
  const openCalendar = () => {
    if (disabled || readOnly || typed?.readOnly === true) return;
    if (studio) setCalOpen(true);
    else {
      // The press on the glyph took the focus from the text; the browser's calendar has none that a page could see.
      if (rootRef.current?.contains(document.activeElement) !== true) picker.current?.focus();
      openPicker(picker.current);
    }
  };
  const closeCalendar = () => {
    setCalOpen(false);
    textRef.current?.focus();
  };
  const fmt: DateFormat = format ?? formatPrefsNow().dateFormat;
  const own = useId();
  const inputId = id ?? `date-field-${own}`;
  const whyId = `${inputId}-why`;
  const shown = value === null ? '' : formatDateAs(value, fmt);
  const [text, setText] = useState(shown);
  const [unreadable, setUnreadable] = useState(false);
  const picker = useRef<HTMLInputElement | null>(null);
  /** Something is typed and not yet left. */
  const typing = useRef(false);
  // A value set from outside (the calendar, a cleared filter, a deep link) replaces what the field shows.
  // In a draft the value follows the typing: a value the text already says leaves the text alone.
  useEffect(() => {
    if (draft && readDay(now.current.text, fmt) === value) return;
    if (storesOnLeave && typing.current) return;
    setText(shown);
    setUnreadable(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  const marked = invalid || fieldInvalid || unreadable;
  const wrongText = t('date.unreadable', { format: t(`date.placeholder.${fmt}`) });
  // The browser holds a form back while a field in it says it is wrong. Without `draft` the host words its own refusal.
  const day = readDay(text, fmt);
  let held = '';
  if (draft && text.trim() !== '') {
    if (day === null) held = wrongText;
    else if (min !== null && day < min) held = t('date.from', { date: formatDateAs(min, fmt) });
    else if (max !== null && day > max) held = t('date.until', { date: formatDateAs(max, fmt) });
  }
  useLayoutEffect(() => {
    textRef.current?.setCustomValidity(held);
  }, [held]);

  const now = useRef({ text, shown, fmt, onChange, storesOnLeave });
  now.current = { text, shown, fmt, onChange, storesOnLeave };
  useEffect(
    () => () => {
      const left = now.current;
      if (!left.storesOnLeave || left.text.trim() === left.shown) return;
      const iso = readDay(left.text.trim(), left.fmt);
      if (iso !== null && formatDateAs(iso, left.fmt) !== left.shown) left.onChange(iso);
    },
    [],
  );

  const commit = () => {
    const typed = now.current.text.trim();
    if (typed === '') {
      typing.current = false;
      setUnreadable(false);
      if (storesOnLeave && required) setText(shown);
      else if (value !== null) onChange(null);
      return;
    }
    const iso = readDay(typed, fmt);
    if (iso === null) {
      setUnreadable(true);
      if (draft && value !== null) onChange(null);
      return;
    }
    typing.current = false;
    setUnreadable(false);
    setText(formatDateAs(iso, fmt));
    if (iso !== value) onChange(iso);
  };
  const leave = (e: FocusEvent<HTMLInputElement>) => {
    commit();
    // Another window in front: the cursor is still here.
    if (document.activeElement !== e.currentTarget) typing.current = false;
  };
  const pick = (iso: string) => {
    if (typed !== undefined) {
      typed.onText(formatDateAs(iso, fmt));
      typed.onDone();
    } else if (iso !== value) onChange(iso);
  };
  const type = (next: string) => {
    typing.current = true;
    setText(next);
    if (!draft) return;
    // Emptied is none at once, as in the browser's own field.
    if (next.trim() === '') {
      setUnreadable(false);
      if (value !== null) onChange(null);
      return;
    }
    const iso = readDay(next, fmt);
    // Year first, the day comes last: "2026-12-3" may still become the 31st.
    if (iso === null || /-\d$/.test(next.trim())) return;
    setUnreadable(false);
    if (iso !== value) onChange(iso);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      if (typed === undefined) commit();
      else typed.onDone();
      return;
    }
    if (e.key === 'Escape' && typed?.onBack !== undefined) {
      // The first Escape is the text's, the next one its card's.
      e.preventDefault();
      e.stopPropagation();
      typed.onBack();
      return;
    }
    if (e.key === 'Escape' && storesOnLeave) {
      typing.current = false;
      now.current.text = shown;
      setText(shown);
      setUnreadable(false);
      return;
    }
    if (e.key === 'ArrowDown' && e.altKey) {
      e.preventDefault();
      openCalendar();
    }
  };
  const described = [describedBy, fieldDescribedBy, unreadable ? whyId : undefined].filter((x): x is string => x !== undefined && x !== '').join(' ');

  return (
    <span ref={rootRef} className={`date-field${className !== undefined ? ` ${className}` : ''}`} data-invalid={marked ? 'true' : undefined}>
      <span
        className="date-field__glyph"
        aria-hidden="true"
        onMouseDown={typed === undefined ? undefined : (e) => e.preventDefault()}
        onClick={(e) => {
          // Inside a <label> the click would go on to the text and take the focus from the calendar.
          e.preventDefault();
          openCalendar();
        }}
      >
        <CalendarGlyph size={16} />
      </span>
      <input
        ref={(el) => {
          textRef.current = el;
          if (typeof inputRef === 'function') inputRef(el);
          else if (inputRef !== undefined && inputRef !== null) (inputRef as { current: HTMLInputElement | null }).current = el;
        }}
        id={inputId}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        className="field date-field__input t-num"
        value={typed?.text ?? text}
        data-field={typed?.name}
        placeholder={placeholder ?? t(`date.placeholder.${fmt}`)}
        aria-label={ariaLabel}
        aria-invalid={marked || undefined}
        aria-describedby={described === '' ? undefined : described}
        aria-keyshortcuts="Alt+ArrowDown"
        // A text box may say it opens a dialog, not whether it is open (axe aria-allowed-attr): the open calendar
        // takes the focus, which says it.
        aria-haspopup={studio ? 'dialog' : undefined}
        title={unreadable ? wrongText : title}
        disabled={disabled}
        required={required}
        readOnly={readOnly || typed?.readOnly === true}
        autoFocus={autoFocus}
        onChange={(e) => (typed === undefined ? type : typed.onText)(e.target.value)}
        onFocus={typed?.onFocus}
        onBlur={typed === undefined ? leave : (e) => (e.relatedTarget?.closest('.date-calendar') ?? null) === null && typed.onBlur(e)}
        onKeyDown={onKeyDown}
      />
      <input
        ref={picker}
        type="date"
        className="date-field__native"
        tabIndex={-1}
        aria-hidden="true"
        value={value ?? ''}
        min={min ?? undefined}
        max={max ?? undefined}
        disabled={disabled}
        onChange={(e) => {
          const iso = e.target.value === '' ? null : e.target.value;
          if (typed !== undefined && iso !== null) pick(iso);
          else if (typed !== undefined) {
            typed.onText('');
            typed.onDone();
          } else if (iso !== value) onChange(iso);
        }}
      />
      {calOpen && studio ? (
        <DateCalendar
          value={value}
          min={min}
          max={max}
          anchor={rootRef.current}
          onClose={closeCalendar}
          onPick={(iso) => {
            typing.current = false;
            setText(formatDateAs(iso, fmt));
            setUnreadable(false);
            closeCalendar();
            pick(iso);
          }}
        />
      ) : null}
      {unreadable && (
        <span id={whyId} className="visually-hidden" role="status">
          {wrongText}
        </span>
      )}
    </span>
  );
}
