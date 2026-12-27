/**
 * Put the cursor into a field that may not be on screen yet (a row the same key just added). THE CURSOR IS THE PERSON'S:
 * it moves by their own key or press, once. Whoever wants to lead somewhere after an answer asks `sinceNow` first.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';

export type FocusField = (key: string, how?: 'select' | 'end') => void;

/** Counts what the person does with keyboard and pointer, on every page that leads somewhere. */
let hands = 0;
const hand = (e: Event) => {
  if (!(e instanceof KeyboardEvent && ['Shift', 'Control', 'Alt', 'Meta'].includes(e.key))) hands++;
};
/** Taken with a press: answers whether the person has done nothing else since. */
export function sinceNow(): () => boolean {
  const was = hands;
  return () => hands === was;
}
/** The cursor stands nowhere: its field is gone or was switched off. */
export const nowhere = (): boolean => document.activeElement === null || document.activeElement === document.body;

/** `onLost`: the field never came, so the page says it another way. */
export function useFocusField(root: RefObject<HTMLElement | null>, onLost?: (key: string) => void): FocusField {
  const wanted = useRef<{ key: string; how: 'select' | 'end'; until: number; still: () => boolean } | null>(null);
  const frame = useRef<number | null>(null);
  const lost = useRef(onLost);
  lost.current = onLost;
  const settle = useCallback(() => {
    const w = wanted.current;
    if (w === null) return;
    // The person has gone on: no field that comes later takes the cursor from them.
    if (!w.still()) {
      wanted.current = null;
      return;
    }
    const key = CSS.escape(w.key);
    // A field first, else the control of a choice in its frame. A card floats outside the page (the own date of Fällig).
    const at = [`[data-field="${key}"]`, `[data-at="${key}"] :is([role="radio"][aria-checked="true"], button, input)`];
    const el = at.flatMap((x) => [root.current?.querySelector<HTMLElement>(x), document.querySelector<HTMLElement>(x)]).find((x) => x != null) ?? null;
    el?.focus();
    if (el === null || (document.activeElement !== el && !el.matches(':disabled'))) {
      // It opens with its card or comes with the engine's answer; one that is not placed yet takes no cursor.
      if (Date.now() > w.until) {
        wanted.current = null;
        lost.current?.(w.key);
      }
      else if (frame.current === null) {
        frame.current = requestAnimationFrame(() => {
          frame.current = null;
          settle();
        });
      }
      return;
    }
    wanted.current = null;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (w.how === 'select') el.select();
      else el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [root]);
  // After every drawing: the row the cursor waits for comes with the engine's answer.
  useEffect(settle);
  useEffect(() => {
    const acts = ['keydown', 'pointerdown', 'mousedown', 'input'] as const;
    for (const e of acts) window.addEventListener(e, hand, true);
    return () => {
      for (const e of acts) window.removeEventListener(e, hand, true);
    };
  }, []);
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      wanted.current = null;
    },
    [],
  );
  return useCallback(
    (key, how = 'select') => {
      wanted.current = { key, how, until: Date.now() + 8000, still: sinceNow() };
      settle();
    },
    [settle],
  );
}
