/**
 * The idempotency keys of the writes of the page «Abschluss». The engine remembers a key for ever and answers its first
 * result again, so a key has to follow the act, not the click:
 *
 *  - An answer that never arrived (the line broke, the server fell over) may have been written. The same act asked again
 *    carries the SAME key, and the engine answers what it did instead of doing it twice.
 *  - An act that was written, or refused, is over. The next one is a new question with a new key, even with the same
 *    words: a revaluation posted again after its reversal must post, not replay the reversed one.
 *  - A state that moved underneath (the month was locked or opened elsewhere) ends every held question too.
 */
import { useCallback, useRef } from 'react';

import { isErr, type RestResponse } from '../../lib/client';

/** Nobody can say whether the engine wrote. */
const UNCLEAR = new Set(['transport_error', 'unexpected_error']);

/**
 * The drafts and postings behind a checklist's items, as one word for `useWriteKeys`: a draft somebody discarded
 * elsewhere is a new state, so making it again is a new act and never replays the discarded one.
 */
export function bookedState(items: readonly { probeResult: { entryIds: readonly string[]; detail: Record<string, unknown> } | null }[]): string {
  return JSON.stringify(items.map((i) => (i.probeResult === null ? null : [i.probeResult.detail.draftIds, i.probeResult.detail.postedIds, i.probeResult.entryIds])));
}

/** What an earlier write of the sequence made is gone, discarded or abandoned elsewhere: a held key would only hand it back, for ever. */
const GONE = new Set(['draft_discarded', 'run_abandoned']);

export interface WriteKeys {
  keyFor: (what: unknown) => string;
  /** Take the answer in. `part` marks one write of a sequence: its key stays held until the whole sequence is through. */
  settle: (what: unknown, body: RestResponse['body'], part?: 'part') => void;
  /** The whole sequence is through. */
  through: () => void;
}

export function useWriteKeys(state = ''): WriteKeys {
  const held = useRef(new Map<string, string>());
  const seen = useRef(state);
  if (seen.current !== state) {
    seen.current = state;
    held.current.clear();
  }
  const keyFor = useCallback((what: unknown) => {
    const asked = JSON.stringify(what);
    const key = held.current.get(asked) ?? crypto.randomUUID();
    held.current.set(asked, key);
    return key;
  }, []);
  const through = useCallback(() => held.current.clear(), []);
  const settle = useCallback((what: unknown, body: RestResponse['body'], part?: 'part') => {
    if (!isErr(body)) {
      if (part === undefined) held.current.clear();
    } else if (GONE.has(body.error)) held.current.clear();
    else if (!UNCLEAR.has(body.error)) held.current.delete(JSON.stringify(what));
  }, []);
  return { keyFor, settle, through };
}
