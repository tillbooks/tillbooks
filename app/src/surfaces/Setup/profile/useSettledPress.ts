/**
 * A press counts only when it began on the button after what the button offers has stood there for a moment, and never from
 * a held key: whoever is typing or pressing when it appears has not chosen it. `since` names what is offered: another one
 * starts anew. `fromTheStart`: what stood there when the button was first drawn counts at once.
 */
import { useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent } from 'react';

const STANDS_MS = 600;

export function useSettledPress(since: number, onPress: (by: HTMLButtonElement) => void, fromTheStart = false) {
  const stood = useRef<{ since: number; from: number } | null>(null);
  if (stood.current === null) stood.current = { since, from: fromTheStart ? -Infinity : performance.now() };
  const press = useRef<{ since: number; counts: boolean; key: boolean } | null>(null);
  useLayoutEffect(() => {
    if (stood.current?.since !== since) stood.current = { since, from: performance.now() };
  }, [since]);
  const settled = (): boolean => stood.current?.since === since && performance.now() - stood.current.from >= STANDS_MS;
  const begin = (key: boolean) => (press.current = { since, counts: settled(), key });
  return {
    onPointerDown: () => void begin(false),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.repeat) e.preventDefault();
      else begin(true);
    },
    onClick: (e: MouseEvent<HTMLButtonElement>) => {
      // A click without a press (a screen reader sends one, `detail` 0) counts once it has stood that long.
      const began = e.detail === 0 && press.current?.key !== true ? null : press.current;
      const counts = began === null ? settled() : began.since === since && began.counts;
      press.current = null;
      if (counts) onPress(e.currentTarget);
    },
  };
}
