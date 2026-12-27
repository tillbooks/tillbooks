/**
 * The rows of a list whose verb answers them all, for a page whose cells change (`TableListOptions.again`).
 *
 * `load` is the page's own reading, with its loading state and its failure. `again` reads behind an act: the rows stand
 * while it runs, and a failure leaves them. An answer, good or failed, counts unless a NEWER question was answered well already: a
 * late one never replaces a newer one, and a newer question that failed never throws an older good answer away.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { UNREADABLE_ANSWER, type Err } from '../../lib/client';
import type { ReadAgain } from './EditCell';

export interface ReadRows<Row> {
  rows: Row[];
  loading: boolean;
  error: Err | null;
  load: () => Promise<void>;
  again: ReadAgain<Row>;
}

/** `read` is memoised by what it asks for (a facet, the company) and read anew when that changes; null: nothing to read yet. */
export function useReadRows<Row>(read: (() => Promise<Row[] | Err>) | null): ReadRows<Row> {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const asked = useRef(0);
  const shown = useRef(0);
  /** The page's own reading that counts: an earlier one says neither «loading» nor «failed» any more. */
  const loads = useRef(0);
  /** What the page asks for now: an answer to another question (a facet moved since) is no answer any more. */
  const current = useRef(read);
  current.current = read;

  /** One question, its number and its answer. */
  const ask = useCallback(async (): Promise<{ mine: number; answer: Row[] | Err }> => {
    if (read === null) return { mine: 0, answer: UNREADABLE_ANSWER };
    const mine = (asked.current += 1);
    let answer: Row[] | Err;
    try {
      answer = await read();
    } catch {
      answer = UNREADABLE_ANSWER;
    }
    if (!('error' in answer) && read === current.current && mine > shown.current) {
      shown.current = mine;
      setRows(answer);
      setError(null);
    }
    return { mine, answer };
  }, [read]);
  const again = useCallback(async (): Promise<readonly Row[] | Err> => (await ask()).answer, [ask]);

  const load = useCallback(async () => {
    const mine = (loads.current += 1);
    if (read === null) return setLoading(false);
    setLoading(true);
    setError(null);
    const question = await ask();
    if (mine !== loads.current) return;
    if ('error' in question.answer && question.mine > shown.current) setError(question.answer);
    setLoading(false);
  }, [read, ask]);

  useEffect(() => {
    void load();
  }, [load]);

  return { rows, loading, error, load, again };
}
