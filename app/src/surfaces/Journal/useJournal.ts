/**
 * What the Journal reads. One verb answers the page: `journal_summary` gives the counts, the days and the heads' value
 * lists for EVERY booking of the question, and the first page of its lines (folded or not); the next pages come by its
 * cursor. Drafts and an opened fold's bookings come from `list_journal`. The browser filters, counts and sums nothing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import type { HeaderFilterState } from '../../components/HeaderFilter';
import type { FoldRows } from './listModel';
import type { Period } from './period';
import type { JournalEntry, JournalHeadValues, JournalItem } from './types';

/** Rows a page of the list asks for. */
export const PAGE = 200;
/** A typed search or filter waits this long after the last keystroke. */
const TYPING_MS = 200;

export interface JournalQuestion {
  readonly period: Period;
  readonly q: string;
  readonly head: HeaderFilterState;
  /** 0: single bookings. Else equal bookings fold from this many. */
  readonly foldFrom: number;
  readonly hideReversed: boolean;
  readonly oldestFirst: boolean;
  /** `/journal?account=1100`: only what touches this account. */
  readonly account: string | null;
  /** `/journal?status=draft&to=…`: the drafts of these days, and nothing that is booked. */
  readonly onlyDrafts: { readonly from: string | null; readonly to: string | null } | null;
}

export interface JournalAnswer {
  readonly count: number;
  readonly total: number;
  readonly days: ReadonlyMap<string, number>;
  readonly values: JournalHeadValues;
  readonly items: readonly JournalItem[];
  readonly itemCount: number;
  readonly nextCursor: string | null;
  readonly baseCurrency: string;
  readonly drafts: readonly JournalEntry[];
  /** The answer to a question for drafts alone: it says nothing about what is booked. */
  readonly draftsAlone: boolean;
}

export type JournalState = { readonly kind: 'loading' } | { readonly kind: 'error'; readonly error: Err } | { readonly kind: 'ok'; readonly answer: JournalAnswer };

function useTyped(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === settled) return undefined;
    // Emptied (a cross, a cleared filter): at once.
    if (value === '' || value === '{}') {
      setSettled(value);
      return undefined;
    }
    const timer = window.setTimeout(() => setSettled(value), TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [value, settled]);
  return settled;
}

export function useJournal(workspaceId: string | null, ask: JournalQuestion, openFolds: ReadonlySet<string>, /** A page or a fold could not be read: the list on screen stays. */ onMissed: () => void) {
  const client = useClient();
  const q = useTyped(ask.q.trim());
  const columns = useTyped(JSON.stringify(ask.head.filters));
  const { from, to } = ask.period;
  const sort = ask.head.sort;

  /** What both verbs are asked with; the period only for what is booked, a draft has no place in one yet. */
  const narrowed = useMemo(() => {
    const filters = JSON.parse(columns) as Record<string, string>;
    return {
      workspaceId,
      ...(q !== '' ? { q } : {}),
      ...(Object.keys(filters).length > 0 ? { columns: filters } : {}),
      ...(sort !== null ? { sort: { by: sort.key, dir: sort.dir } } : ask.oldestFirst ? { sort: { by: 'date', dir: 'asc' } } : {}),
      ...(ask.account !== null ? { account: ask.account } : {}),
    };
  }, [workspaceId, q, columns, sort, ask.oldestFirst, ask.account]);
  const booked = useMemo(
    () => ({ ...narrowed, status: 'posted', from, to, ...(ask.hideReversed ? { hideReversed: true } : {}) }),
    [narrowed, from, to, ask.hideReversed],
  );
  const { onlyDrafts } = ask;
  const drafted = useMemo(
    () => ({ ...narrowed, status: 'draft', facts: true, ...(onlyDrafts?.from != null ? { from: onlyDrafts.from } : {}), ...(onlyDrafts?.to != null ? { to: onlyDrafts.to } : {}) }),
    [narrowed, onlyDrafts?.from, onlyDrafts?.to],
  );
  const draftsAlone = onlyDrafts !== null;
  const foldFrom = q === '' ? ask.foldFrom : 0;

  const [state, setState] = useState<JournalState>({ kind: 'loading' });
  const [folds, setFolds] = useState<ReadonlyMap<string, FoldRows>>(new Map());
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  /** An answer is on its way while an older one stands on screen. */
  const [asking, setAsking] = useState(false);

  useEffect(() => {
    if (workspaceId === null) return undefined;
    seq.current += 1;
    const mine = seq.current;
    setAsking(true);
    void Promise.all([
      client.call('journal_summary', { ...booked, foldFrom, limit: PAGE }),
      client.call('list_journal', drafted),
    ]).then(([summary, drafts]) => {
      if (mine !== seq.current) return;
      setAsking(false);
      if (isErr(summary.body)) {
        setState({ kind: 'error', error: summary.body });
        return;
      }
      if (isErr(drafts.body)) {
        setState({ kind: 'error', error: drafts.body });
        return;
      }
      const b = summary.body as unknown as Omit<JournalAnswer, 'days' | 'drafts' | 'draftsAlone'> & { days: { date: string; count: number }[] };
      const found = drafts.body.entries as unknown as readonly JournalEntry[];
      setFolds(new Map());
      setState({
        kind: 'ok',
        answer: { ...b, days: new Map(b.days.map((d) => [d.date, d.count])), drafts: found, draftsAlone, ...(draftsAlone ? { count: found.length, items: [], itemCount: 0, nextCursor: null } : {}) },
      });
    });
    return undefined;
  }, [client, workspaceId, booked, drafted, draftsAlone, foldFrom, nonce]);

  // An opened fold reads its bookings once, and again after the list was read again.
  const answer = state.kind === 'ok' ? state.answer : null;
  const loadFold = useCallback(
    async (key: string, cursor: string | null) => {
      const mine = seq.current;
      const { body } = await client.call('list_journal', { ...booked, fold: key, limit: PAGE, ...(cursor !== null ? { cursor } : {}) });
      if (mine !== seq.current) return;
      if (isErr(body)) {
        if (body.error === 'stale_cursor') setNonce((n) => n + 1);
        else onMissed();
        return;
      }
      const entries = body.entries as unknown as readonly JournalEntry[];
      const next = (body as { nextCursor?: string | null }).nextCursor ?? null;
      // A page belongs to the place it was asked from: the same press twice adds it once.
      setFolds((held) => {
        const had = held.get(key);
        if (cursor !== null && had?.nextCursor !== cursor) return held;
        return new Map(held).set(key, { entries: cursor === null ? entries : [...(had?.entries ?? []), ...entries], nextCursor: next });
      });
    },
    [client, booked, onMissed],
  );
  useEffect(() => {
    if (answer === null || foldFrom === 0) return;
    for (const item of answer.items) if ('fold' in item && openFolds.has(item.fold.key) && !folds.has(item.fold.key)) void loadFold(item.fold.key, null);
    // `folds` is read, not watched: a fold that just arrived asks for nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answer, openFolds, foldFrom, loadFold]);

  const more = useCallback(
    async (fold: string | null) => {
      if (fold !== null) {
        const held = folds.get(fold);
        if (held !== undefined && held.nextCursor !== null) await loadFold(fold, held.nextCursor);
        return;
      }
      if (answer === null || answer.nextCursor === null) return;
      const mine = seq.current;
      const { body } = await client.call('journal_summary', { ...booked, foldFrom, limit: PAGE, cursor: answer.nextCursor });
      if (mine !== seq.current) return;
      if (isErr(body)) {
        // Booked into between two pages, a fold moved: read the list again rather than leave bookings out.
        if (body.error === 'stale_cursor') setNonce((n) => n + 1);
        else onMissed();
        return;
      }
      const page = body as unknown as { items: readonly JournalItem[]; nextCursor: string | null };
      setState((held) => (held.kind === 'ok' && held.answer.nextCursor === answer.nextCursor ? { kind: 'ok', answer: { ...held.answer, items: [...held.answer.items, ...page.items], nextCursor: page.nextCursor } } : held));
    },
    [answer, booked, client, foldFrom, folds, loadFold, onMissed],
  );

  const retry = useCallback(() => {
    setState({ kind: 'loading' });
    setNonce((n) => n + 1);
  }, []);
  /** Read again behind the list on screen: after a write nothing blinks. */
  const reload = useCallback(() => setNonce((n) => n + 1), []);

  return { state, folds, more, retry, reload, asking, folding: foldFrom > 0 };
}
