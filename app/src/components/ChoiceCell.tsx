/**
 * ChoiceCell: a value in a table or beside a record that is changed where it stands (S10, the owner's pick «In der
 * Tabelle» of 25.12.2026). At rest it is the value with a dotted line; a click opens a small list below it: one choice
 * per line, the one in force ticked, what follows from a choice (a day, an amount) at its right. Only what a person types
 * has an edge, and such a field stands under the choices, after a hairline.
 *
 * A choice acts at once: nothing is confirmed. The host stores it and says so with a toast that takes it back. While the
 * host stores, the list waits; a refusal stands in the list, in words, and the list stays open.
 *
 * WITHOUT THE RIGHT the value is plain text: no line, no list. The page says once who can give the right.
 *
 * WHAT IS TYPED is stored with Enter, or when the list is left (a press beside it, Tab out of it). A press on a choice
 * wins over it, Escape gives it up, and leaving the window stores nothing (`choiceLeave.ts`).
 *
 * The list always opens below its value; on a low row the page scrolls to make the room.
 *
 * Keyboard: Enter or Space opens with the cursor on the choice in force; the arrows walk the lines, Home and End jump,
 * Escape closes and puts the cursor back on the value.
 */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';

import { ChoiceLeave } from './choiceLeave';
import { FloatingCard } from './FloatingCard';
import { Tooltip } from './Tooltip';
import { DoneCheckGlyph } from './icons';
import './ChoiceCell.css';

export interface Choice {
  key: string;
  label: string;
  /** What follows from it, at the right: a day, an amount. */
  end?: string;
  /** The one in force. */
  checked?: boolean;
  /** A glyph before the words, where the list is a list of acts and nothing is ticked. */
  glyph?: ReactNode;
  /** A hairline above it: what follows is another kind of choice (the note is done, not changed). */
  rule?: boolean;
  onPick: () => void;
}

export interface ChoiceCellProps {
  /** The accessible name of the value («Fällig, R-2026-0871»). */
  label: string;
  /** What stands there. */
  value: ReactNode;
  /** What the value hides, on hover or focus: the day the invoice prints, the reason, the usual fee. Empty while it is not known yet: the value keeps its place in the page. */
  tip?: string | undefined;
  choices: readonly Choice[];
  /**
   * What a person types, under the choices: a labelled field of the host. It gets `close`, for a field that is done
   * by itself (a day picked in the calendar).
   */
  typed?: ((close: () => void) => ReactNode) | undefined;
  /** The typed value comes first and the choices act on it (an amount, then its reason). */
  typedFirst?: boolean;
  /** Plain text: no right, or nothing to change. */
  readOnly?: boolean;
  /** The host stores a choice. */
  busy?: boolean;
  /** Why the last choice was refused, in words. */
  refusal?: string | null;
  /** The list opens or closes: the host forgets an old refusal. */
  onOpenChange?: (open: boolean) => void;
  /** Tabular figures, for an amount. */
  numeric?: boolean;
  /** The host closes it (after a choice was stored). */
  openState?: [boolean, (open: boolean) => void];
  className?: string;
}

export interface ChoiceCardProps {
  open: boolean;
  /** What the list hangs from. */
  anchorRef: RefObject<Element | null>;
  label: string;
  choices: readonly Choice[];
  typed?: ((close: () => void) => ReactNode) | undefined;
  /** The typed value comes first and the choices act on it (an amount, then its reason). */
  typedFirst?: boolean;
  busy?: boolean;
  refusal?: string | null;
  align?: 'start' | 'end';
  id?: string;
  /** Escape, or the host's own field is done: the cursor goes back to where it came from. A press beside it only closes. */
  onClose: (back: boolean) => void;
}

/** The list alone, for a host with a trigger of its own (an entry of a row's menu). */
export function ChoiceCard({ open, anchorRef, label, choices, typed, typedFirst = false, busy = false, refusal = null, align = 'start', id, onClose }: ChoiceCardProps) {
  const card = useRef<HTMLDivElement | null>(null);
  const [fields] = useState(() => new Set<() => void>());
  const leaveFields = useCallback(() => { for (const leave of [...fields]) leave(); }, [fields]);
  // The value the list hangs from is beside the list too: a press on it closes the list, so what was typed is stored.
  useEffect(() => {
    const anchor = anchorRef.current;
    if (!open || anchor === null) return undefined;
    anchor.addEventListener('pointerdown', leaveFields, true);
    return () => anchor.removeEventListener('pointerdown', leaveFields, true);
  }, [open, anchorRef, leaveFields]);
  /** Tab was the last key: only then does a lost focus mean that the person left the list. */
  const tabbed = useRef(false);
  const inList = (node: Element | null): boolean => node !== null && (card.current?.contains(node) === true || node.closest('.date-calendar') !== null);
  const walk = (event: KeyboardEvent<HTMLDivElement>) => {
    tabbed.current = event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey;
    const all = Array.from(card.current?.querySelectorAll<HTMLElement>('[data-choice]') ?? []);
    const at = all.indexOf(document.activeElement as HTMLElement);
    // A long list (the companies who may pay): a letter jumps to the next line that begins with it.
    if (at >= 0 && event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const letter = event.key.toLocaleLowerCase();
      const next = [...all.slice(at + 1), ...all.slice(0, at)].find((row) => (row.textContent ?? '').trim().toLocaleLowerCase().startsWith(letter));
      if (next !== undefined) {
        event.preventDefault();
        next.focus();
      }
      return;
    }
    // A field in the list keeps its own keys.
    if (at < 0 && (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) return;
    const to = event.key === 'ArrowDown' ? (at + 1) % all.length : event.key === 'ArrowUp' ? (at - 1 + all.length) % all.length : event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : -1;
    if (to < 0 || all.length === 0) return;
    event.preventDefault();
    all[to]?.focus();
  };
  const begin = (node: HTMLDivElement | null) => {
    if (node === null || node.contains(document.activeElement)) return;
    const all = Array.from(node.querySelectorAll<HTMLElement>('[data-choice]'));
    (node.querySelector<HTMLElement>('[data-begin]') ?? all.find((r) => r.getAttribute('aria-checked') === 'true') ?? all[0] ?? node.querySelector<HTMLElement>('input, textarea'))?.focus();
  };
  return (
    <FloatingCard
      open={open}
      anchorRef={anchorRef}
      cardRef={card}
      align={align}
      below
      dialog
      follow
      {...(id === undefined ? {} : { id })}
      aria-label={label}
      aria-busy={busy || undefined}
      className="choice-cell-card"
      onDismiss={() => onClose(false)}
      onLeave={(by) => {
        if (by === 'press') leaveFields();
        onClose(by === 'escape');
      }}
      onKeyDown={walk}
      onPointerDown={() => { tabbed.current = false; }}
      onBlur={(event) => {
        // The window was left, not the list: the cursor still stands in its field.
        if (!tabbed.current || document.activeElement === event.target || inList(event.relatedTarget)) return;
        tabbed.current = false;
        leaveFields();
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <ChoiceLeave.Provider value={fields}>
      <div ref={begin} className="choice-cell-body">
        {typedFirst && typed !== undefined && <div className={`choice-cell-typed ${choices.length > 0 ? 'choice-cell-typed--before' : ''}`.trim()}>{typed(() => onClose(true))}</div>}
        {choices.length > 0 && (
          <div role={choices.some((c) => c.checked !== undefined) ? 'radiogroup' : 'group'} aria-label={label} className="choice-cell-list">
            {choices.map((c) => (
              <button
                key={c.key}
                type="button"
                data-choice
                className={c.rule === true ? 'choice-cell-row choice-cell-row--rule' : 'choice-cell-row'}
                {...(c.checked === undefined ? {} : { role: 'radio', 'aria-checked': c.checked })}
                disabled={busy}
                onClick={c.onPick}
              >
                <span className="choice-cell-tick" aria-hidden="true">{c.checked === true ? <DoneCheckGlyph size={16} /> : (c.glyph ?? null)}</span>
                <span className="choice-cell-words">{c.label}</span>
                {c.end !== undefined && <span className="choice-cell-end t-num">{c.end}</span>}
              </button>
            ))}
          </div>
        )}
        {!typedFirst && typed !== undefined && <div className={`choice-cell-typed ${choices.length > 0 ? 'choice-cell-typed--after' : ''}`.trim()}>{typed(() => onClose(true))}</div>}
        {refusal !== null && <p className="choice-cell-refusal" role="alert">{refusal}</p>}
      </div>
      </ChoiceLeave.Provider>
    </FloatingCard>
  );
}

export function ChoiceCell({ label, value, tip, choices, typed, typedFirst = false, readOnly = false, busy = false, refusal = null, onOpenChange, numeric = false, openState, className = '' }: ChoiceCellProps) {
  const own = useState(false);
  const [open, setOpenRaw] = openState ?? own;
  const trigger = useRef<HTMLButtonElement | null>(null);
  /** Whether the list stood open when the press began: what was typed may be stored, and the list closed, before the click. */
  const pressed = useRef<boolean | null>(null);
  // A host closes the list itself once a choice is stored. The chosen row is gone then, and the keyboard's place with it:
  // it goes back to the value, unless the person has already put it somewhere else.
  const wasOpen = useRef(open);
  useEffect(() => {
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (!closed) return;
    const at = document.activeElement;
    if (at === null || at === document.body || !at.isConnected) trigger.current?.focus();
  }, [open]);
  // What was stored on leaving and then refused: the list comes back with the words, never silence.
  useEffect(() => {
    if (refusal !== null && refusal !== undefined) setOpenRaw(true);
  }, [refusal, setOpenRaw]);
  const id = useId();
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenRaw(next);
      onOpenChange?.(next);
    },
    [setOpenRaw, onOpenChange],
  );

  if (readOnly) return <span className={`choice-cell-text ${numeric ? 't-num' : ''} ${className}`.trim()}>{value}</span>;

  const button = (
      <button
        ref={trigger}
        type="button"
        className={`choice-cell ${numeric ? 't-num' : ''} ${className}`.trim()}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        onPointerDown={() => { pressed.current = open; }}
        onClick={(event) => {
          // The value may stand in a row that opens on a click.
          event.stopPropagation();
          const was = event.detail > 0 && pressed.current !== null ? pressed.current : open;
          pressed.current = null;
          setOpen(!was);
        }}
      >
        {value}
      </button>
  );
  return (
    <>
      {tip === undefined ? button : <Tooltip content={tip === '' ? label : tip} placement="bottom" align="start" suppressed={open || tip === ''}>{button}</Tooltip>}
      <ChoiceCard
        open={open}
        anchorRef={trigger}
        id={id}
        label={label}
        choices={choices}
        typed={typed}
        typedFirst={typedFirst}
        busy={busy}
        refusal={refusal}
        onClose={(back) => {
          setOpen(false);
          if (back) trigger.current?.focus();
        }}
      />
    </>
  );
}

export default ChoiceCell;
