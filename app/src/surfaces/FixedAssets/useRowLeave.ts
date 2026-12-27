/**
 * When a row of cost centre shares is left: one rule for the editor and the Verteilschlüssel
 * (docs/planning/design/asset-cost-centre-leave-paper.md).
 *
 * It does not guess from one blur. After everything the person does, and after every change of the desk, it asks: is
 * there a whole draft in a row the person is not in? That row is left. A question asked once too often does no harm.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import { formatPrefsNow } from '../../i18n';
import { readDay } from '../../components/DateField';

/** Where an element belongs: a percent field of a row, a part of it that is no field, or the page (null). */
export interface Place {
  row: string;
  part: boolean;
}

interface Here extends Place {
  el: Element;
}

export interface RowLeave {
  /** The place of an element; `null` is the page. */
  place: (el: Element) => Place | null;
  /** The editor: each percent field is left by itself, and its open calendar belongs to it. */
  each: boolean;
  /** The rows that hold a whole draft which leaving would store now. */
  drafts: () => string[];
  leave: (row: string) => void;
  /** The screen goes away: what `leave` cannot store because of a day typed and not yet handed on. */
  goes?: () => void;
}

/** `change`: whatever tells that the desk changed. Returns the question itself, for a click that cannot wait. */
export function useRowLeave(rule: RowLeave, change: unknown): () => void {
  const latest = useRef(rule);
  latest.current = rule;
  const here = useRef<Here | null>(null);
  const pressed = useRef<Element | null>(null);
  const key = useRef(false);
  /** The element the focus came to last. */
  const went = useRef<Element | null>(null);
  const timer = useRef<number | null>(null);

  const ask = useCallback(() => {
    const { place, each, drafts, leave } = latest.current;
    const before = here.current;
    const stays = before !== null && before.el.isConnected ? before : null;
    const at = (el: Element): Here | null => {
      if (el.closest('.date-calendar') !== null) return each ? stays : null;
      const p = place(el);
      return p === null ? null : { ...p, el };
    };
    const active = document.activeElement;
    let now: Here | null;
    if (!document.hasFocus()) now = stays?.part === true ? stays : null;
    else if (active !== null && active !== document.body && active !== document.documentElement) now = at(active);
    else if (pressed.current !== null) now = pressed.current.isConnected ? at(pressed.current) : null;
    else if (key.current) now = null;
    // The focus went by itself (a field shut while the book is read): the person has not moved.
    // Unless it had gone on to something that is shut or gone by now («Rückgängig», clicked fast): then that counts.
    else if (went.current === null || went.current === before?.el) now = stays;
    else now = went.current.isConnected ? at(went.current) : null;
    key.current = false;
    here.current = now;
    for (const row of drafts()) {
      const inRow = now !== null && now.row === row && (!each || now.part || before === null || before.part || before.row !== row || before.el === now.el);
      if (!inRow) leave(row);
    }
  }, []);

  const soon = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      ask();
    }, 0);
  }, [ask]);

  useEffect(() => {
    const press = (e: Event) => {
      pressed.current = e.target instanceof Element ? e.target : null;
      soon();
    };
    const typed = () => {
      pressed.current = null;
      key.current = true;
      soon();
    };
    const came = (e: Event) => {
      pressed.current = null;
      went.current = e.target instanceof Element ? e.target : null;
      soon();
    };
    // Typing in a field says that the person is in it, however quickly it follows the move there.
    const wrote = (e: Event) => {
      if (!(e.target instanceof Element) || e.target !== document.activeElement) return;
      const p = latest.current.place(e.target);
      if (p === null) return;
      here.current = { ...p, el: e.target };
      went.current = e.target;
    };
    document.addEventListener('input', wrote, true);
    document.addEventListener('change', wrote, true);
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('mousedown', press, true);
    document.addEventListener('keydown', typed, true);
    document.addEventListener('focusin', came, true);
    document.addEventListener('focusout', soon, true);
    window.addEventListener('blur', soon);
    return () => {
      document.removeEventListener('input', wrote, true);
      document.removeEventListener('change', wrote, true);
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('mousedown', press, true);
      document.removeEventListener('keydown', typed, true);
      document.removeEventListener('focusin', came, true);
      document.removeEventListener('focusout', soon, true);
      window.removeEventListener('blur', soon);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
  }, [soon]);

  useEffect(soon, [soon, change]);

  // A screen that goes away is left, before its view closes (that happens in a passive effect, later).
  useLayoutEffect(
    () => () => {
      for (const row of latest.current.drafts()) latest.current.leave(row);
      latest.current.goes?.();
    },
    [],
  );

  return ask;
}

/** The day the day field of this screen says, by its text as it stands; null when it cannot be read. */
export function dayInField(root: RefObject<HTMLElement | null>): string | null {
  const text = root.current?.querySelector<HTMLInputElement>('.date-field__input')?.value.trim() ?? '';
  return text === '' ? null : readDay(text, formatPrefsNow().dateFormat);
}

/** Whether the day field of this screen shows the day a store would go to. */
export function showsDay(root: RefObject<HTMLElement | null>, day: string | null): boolean {
  return day !== null && dayInField(root) === day;
}
