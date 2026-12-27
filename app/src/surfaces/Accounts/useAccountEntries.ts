/**
 * The entries behind the one open account (audit point accounts-2): the engine's Kontoblatt over the page's window,
 * the last ones on top, so the first running balance is the balance of the row above it.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import type { Err } from '../../lib/client';
import { readLedger, type AccountLedger, type EntryLine, type YearFigures } from './figures';

/** The lines shown under a row; the Kontoblatt has all of them. */
export const LAST_ENTRIES = 10;

export type EntriesRead =
  | { state: 'loading' }
  | { state: 'failed'; error: Err; retry: () => void }
  | {
      state: 'ready';
      lines: EntryLine[];
      /** All lines of the window, shown or not. */
      count: number;
      /** What the account opened with, once every line is on screen: it closes the sum. */
      openingMinor: number | null;
    };

/** `figures` is a new object after every read of the page, and then the open account is read again too. */
export function useAccountEntries(workspaceId: string, accountId: string | null, figures: YearFigures | null): EntriesRead {
  const client = useClient();
  const [read, setRead] = useState<{ accountId: string; result: AccountLedger | Err } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (accountId === null || figures === null) return undefined;
    let live = true;
    void readLedger(client, workspaceId, accountId, figures).then((result) => {
      if (live) setRead({ accountId, result });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, accountId, figures, attempt]);

  if (read === null || read.accountId !== accountId) return { state: 'loading' };
  if ('error' in read.result) return { state: 'failed', error: read.result, retry };
  const { view, lines } = read.result;
  return {
    state: 'ready',
    lines: lines.slice(-LAST_ENTRIES).reverse(),
    count: lines.length,
    openingMinor: lines.length <= LAST_ENTRIES && view.openingMinor !== 0 ? view.openingMinor : null,
  };
}
