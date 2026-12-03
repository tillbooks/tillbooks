/**
 * D239 pj-te-double: ONE CLICK, ONE WRITE (the `lg-mv-double` fix, generalised for the Zeit screen).
 *
 * Every write names a SLOT (the form or the row act it belongs to). The slot keeps one idempotency key until the
 * write lands, so a double click, or a retry after a lost answer, replays the same write instead of making a
 * second one; and only one write runs at a time, so the second click of a double click finds the first in flight
 * and does nothing. A refusal renews the key (the engine memoises a refusal, so a corrected retry must be new).
 */
import { useCallback, useRef, useState } from 'react';

const newKey = () => crypto.randomUUID();

export function useWriteOnce(): {
  /** The key the slot's next write carries. */
  keyFor: (slot: string) => string;
  /** Run `fn` unless a write is already in flight; `done(true)` retires the slot's key. */
  once: <T>(slot: string, fn: (key: string) => Promise<{ landed: boolean; value: T }>) => Promise<T | null>;
  saving: boolean;
} {
  const keys = useRef(new Map<string, string>());
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);

  const keyFor = useCallback((slot: string) => {
    let key = keys.current.get(slot);
    if (key === undefined) {
      key = newKey();
      keys.current.set(slot, key);
    }
    return key;
  }, []);

  const once = useCallback(
    async <T,>(slot: string, fn: (key: string) => Promise<{ landed: boolean; value: T }>): Promise<T | null> => {
      if (inFlight.current) return null;
      inFlight.current = true;
      setSaving(true);
      try {
        const { landed, value } = await fn(keyFor(slot));
        // Landed or refused: the next write of this slot is a new one.
        keys.current.delete(slot);
        return landed ? value : null;
      } finally {
        inFlight.current = false;
        setSaving(false);
      }
    },
    [keyFor],
  );

  return { keyFor, once, saving };
}
