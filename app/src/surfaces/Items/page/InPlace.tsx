/**
 * A VALUE THAT IS TEXT UNTIL IT IS CHANGED (S3, S23; COMPONENTS.md block 7). It reads as text; a click, `Enter`, `E` or F2 makes
 * it a field, leaving the field stores it. `Escape` puts it back. What cannot be read as a value is refused in the field;
 * what the engine refuses comes back with its reason beside it and what was typed.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { useT } from '../../../i18n';
import { Select, type SelectOption } from '../../../components/Select';

/** What a typed value becomes: a change to store, or why it is none. */
export type Typed<P> = { patch: P } | { error: string };

export type Edit<P> =
  | { kind: 'text' | 'long'; start: string; numeric?: boolean; max?: number; placeholder?: string; read: (typed: string) => Typed<P> }
  | { kind: 'choice'; start: string; options: SelectOption[]; read: (value: string) => Typed<P> };

export interface Refusal {
  why: string;
  /** Somebody else stored another value meanwhile: the words for the one that stands. «Ersetzen» beside them, or `Enter`, puts what was typed over it. */
  stands?: (now: string) => string;
}

export interface InPlaceProps<P> {
  label: string;
  /** What stands there; empty shows a dash. */
  value: string;
  edit: Edit<P> | null;
  /** The field opens: what stands now is what the person sees, and what a change of it rests on. */
  onOpen?: () => void;
  /** Stores it. Answers why it was refused, or null. */
  onStore: (patch: P) => Promise<Refusal | null>;
  /** Said when a value was left behind that is none. */
  onDropped?: (why: string) => void;
  /** Said when what was stored is refused and this field is gone by then. */
  onRefused?: (why: string) => void;
  /** Shown in place of the dash (the name of a new item). */
  placeholder?: string;
  /** In place of the dash: a word and its sign for the eye, and the same in words for a reader. */
  empty?: { says: string; shows: ReactNode };
  /** Behind the value, for the eye alone (a comma). */
  after?: string;
  className?: string;
  /** Opens as a field at once (a new item's name). */
  open?: boolean;
  describedBy?: string;
}

export function InPlace<P>({ label, value, edit, onOpen, onStore, onDropped, onRefused, placeholder, empty, after, className = '', open = false, describedBy }: InPlaceProps<P>): ReactNode {
  const t = useT();
  const [typed, setTyped] = useState<string | null>(open && edit !== null ? edit.start : null);
  const [why, setWhy] = useState<Refusal | null>(null);
  const id = useId();
  const box = useRef<HTMLSpanElement | null>(null);
  const text = useRef<HTMLButtonElement | null>(null);
  const alive = useRef(true);
  /** What stood there when the field was opened. Left as it was, it stores nothing, whatever stands there by then. */
  const begun = useRef(edit?.start ?? '');
  const latest = useRef({ edit, onOpen });
  latest.current = { edit, onOpen };
  /** What was typed while somebody else stored another value: it comes back with the field, and there only `Enter` or «Ersetzen» puts it over that one. */
  const kept = useRef<string | null>(null);
  /** It comes back with what was refused while the person is in another field already: the caret stays there. */
  const aside = useRef(false);
  /** Counts every opening and every store: only the newest one may still put its text back into the field. */
  const turn = useRef(0);
  /** The field is going: the blur that comes with it stores nothing a second time. */
  const going = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const editing = typed !== null && edit !== null;
  // The field opens with the caret in it and its text marked; a choice opens its list at once.
  useEffect(() => {
    if (!editing || box.current === null) return;
    going.current = false;
    const field = box.current.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
    if (field !== null) {
      if (aside.current) {
        aside.current = false;
        return;
      }
      field.focus({ preventScroll: true });
      field.select();
      return;
    }
    const list = box.current.querySelector<HTMLButtonElement>('[role="combobox"]');
    list?.focus({ preventScroll: true });
    list?.click();
  }, [editing]);

  /** Opens the field with `raw` in it, on what stands now. */
  const opens = (raw?: string) => {
    const now = latest.current;
    if (now.edit === null) return;
    turn.current += 1;
    begun.current = now.edit.start;
    now.onOpen?.();
    setTyped(raw ?? kept.current ?? now.edit.start);
  };
  const leave = (back: boolean) => {
    going.current = true;
    setTyped(null);
    if (!back) return;
    window.requestAnimationFrame(() => {
      // Whoever went on to another field in the meantime keeps the caret there.
      const at = document.activeElement;
      if (at === null || at === document.body || box.current?.contains(at) === true) text.current?.focus({ preventScroll: true });
    });
  };
  const store = async (raw: string, back: boolean) => {
    if (edit === null) return;
    if (raw === begun.current || raw === edit.start) {
      setWhy(null);
      kept.current = null;
      leave(back);
      return;
    }
    const next = edit.read(raw);
    if ('error' in next) {
      if (back) {
        setWhy({ why: next.error });
        return;
      }
      // Left with something that is no value: what stood there stands again, and the page says so.
      setWhy(null);
      leave(false);
      onDropped?.(next.error);
      return;
    }
    setWhy(null);
    kept.current = null;
    leave(back);
    const mine = (turn.current += 1);
    const refused = await onStore(next.patch);
    if (refused === null) return;
    if (!alive.current || mine !== turn.current) {
      onRefused?.(refused.why);
      return;
    }
    setWhy(refused);
    kept.current = refused.stands === undefined ? null : raw;
    if (edit.kind === 'choice') return;
    // Whoever is already in another field stays there; the reason stands beside this one.
    const at = document.activeElement;
    const here = at === null || at === document.body || box.current?.contains(at) === true;
    if (!here && kept.current === null) return;
    aside.current = !here;
    opens(raw);
  };

  const error =
    why === null ? null : (
      <span className="ip__why" role="alert" id={`${id}-why`}>
        {why.stands?.(value) ?? why.why}
        {why.stands === undefined || typed === null || edit?.kind === 'choice' ? null : (
          <>
            {' '}
            <button type="button" className="btn btn--secondary btn--sm ip__replace" onMouseDown={(e) => e.preventDefault()} onClick={() => void store(typed, true)}>
              {t('itemPage.replace')}
            </button>
          </>
        )}
      </span>
    );
  const said = [describedBy, why === null ? undefined : `${id}-why`].filter((x) => x !== undefined).join(' ') || undefined;
  if (!editing) {
    const shown = value !== '' ? `${value}${after ?? ''}` : (empty?.shows ?? `${placeholder ?? '–'}${after ?? ''}`);
    if (edit === null)
      return (
        <span className={`ip ${className}`}>
          <span className={`ip__text${value === '' ? ' is-empty' : ''}`}>{shown}</span>
        </span>
      );
    return (
      <span className={`ip ${className}`} ref={box}>
        <button
          type="button"
          ref={text}
          className={`ip__text ip__open${value === '' ? ' is-empty' : ''}${why === null ? '' : ' is-wrong'}`}
          aria-label={value !== '' ? `${label}: ${value}` : empty === undefined ? label : `${label}: ${empty.says}`}
          aria-describedby={said}
          onClick={() => opens()}
          onKeyDown={(e: KeyboardEvent) => {
            if ((e.key === 'e' || e.key === 'E' || e.key === 'F2') && !e.metaKey && !e.ctrlKey && !e.altKey) {
              e.preventDefault();
              opens();
            }
          }}
        >
          {shown}
        </button>
        {error}
      </span>
    );
  }

  if (edit.kind === 'choice')
    return (
      <span className={`ip ip--choice ${className}`} ref={box}>
        <Select
          value={edit.start}
          options={edit.options}
          ariaLabel={label}
          invalid={why !== null}
          describedBy={said}
          popMinWidth={200}
          onChange={(v) => void store(v, true)}
          onOpenChange={(isOpen) => {
            if (!isOpen && alive.current) leave(box.current?.contains(document.activeElement) === true);
          }}
        />
      </span>
    );
  const Tag = edit.kind === 'long' ? 'textarea' : 'input';
  return (
    <span className={`ip ${className}`} ref={box}>
      <Tag
        className={`ip__text ip__field${edit.kind === 'long' ? ' ip__field--long' : ''}${why === null ? '' : ' is-wrong'}`}
        value={typed}
        data-holds-escape=""
        aria-label={label}
        aria-invalid={why !== null || undefined}
        aria-describedby={said}
        maxLength={edit.max}
        placeholder={edit.placeholder ?? placeholder}
        inputMode={edit.numeric === true ? 'decimal' : undefined}
        autoComplete="off"
        {...(edit.kind === 'long' ? { rows: 4 } : {})}
        onChange={(e) => {
          setTyped(e.target.value);
          if (kept.current !== null) kept.current = e.target.value;
          else if (why !== null) setWhy(null);
        }}
        onKeyDown={(e: KeyboardEvent) => {
          // In a long text a plain Enter is a new line.
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && (edit.kind !== 'long' || e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void store(typed, true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setWhy(null);
            kept.current = null;
            leave(true);
          }
        }}
        onBlur={() => {
          // What was refused stays in its box until it is replaced or given up.
          if (!going.current && kept.current === null) void store(typed, false);
        }}
      />
      {error}
    </span>
  );
}
