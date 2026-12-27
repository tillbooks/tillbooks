/**
 * The words for the two states of a closed period (G22 §11.6, `closing.lock_words`): the stored kinds stay `soft` and
 * `hard`, and a message names them by the company's choice (`closing.lock.<words>.<kind>`, `period.state.<words>.<kind>`).
 */
import { useEffect, useState } from 'react';

import { useOptionalWorkspaceId } from '../app/workspace';
import { isErr } from './client';
import { useOptionalClient } from './client-context';

export const LOCK_WORDS = ['soft_hard', 'closed_firm', 'closed_final'] as const;
export type LockWords = (typeof LOCK_WORDS)[number];

/** The company's words; until they are read, and where they cannot be, the default. */
export function useLockWords(): LockWords {
  const client = useOptionalClient();
  const workspaceId = useOptionalWorkspaceId();
  const [words, setWords] = useState<LockWords>('soft_hard');
  useEffect(() => {
    if (workspaceId === null || client === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'closing.lock_words' }).then(({ body }) => {
      const value = isErr(body) ? null : (body as { setting?: { value?: unknown } } | null)?.setting?.value;
      if (live) setWords(LOCK_WORDS.find((w) => w === value) ?? 'soft_hard');
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return words;
}
