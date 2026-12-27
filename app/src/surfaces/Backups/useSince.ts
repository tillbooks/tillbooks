/**
 * What happened since a backup: one reading, one owner. A reading is one call of `backup_changes`, so its counts, its list
 * and the entries that differ always belong together. What is answered for another company, another backup or an earlier
 * round is dropped where it arrives, and nothing is ever shown for a key that is not the current one.
 */
import { useEffect, useState } from 'react';

import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import type { Since } from './model';

export type Reading =
  /** Nothing to compare: no backup, or a file that is not in the list. */
  | { state: 'none' }
  | { state: 'reading' }
  | { state: 'failed'; error: Err }
  | { state: 'ready'; answer: Since };

/** The newest rows the list holds; the counts are those of all. */
export const ROWS = 2_000;
const FAILED = { ok: false, error: 'transport_error' } as Err;

export function useSince(workspaceId: string | null, backupId: string | null, round: number): Reading {
  const client = useClient();
  const key = workspaceId === null || backupId === null ? null : JSON.stringify([workspaceId, backupId, round]);
  const [read, setRead] = useState<{ key: string; is: Reading } | null>(null);
  useEffect(() => {
    if (key === null) return;
    let live = true;
    const say = (is: Reading) => {
      if (live) setRead({ key, is });
    };
    client.call('backup_changes', { workspaceId, backupId, limit: ROWS }).then(
      ({ body }) => say(isErr(body) ? { state: 'failed', error: body } : { state: 'ready', answer: body as unknown as Since }),
      () => say({ state: 'failed', error: FAILED }),
    );
    return () => {
      live = false;
    };
  }, [client, key, workspaceId, backupId]);
  if (key === null) return { state: 'none' };
  return read?.key === key ? read.is : { state: 'reading' };
}
