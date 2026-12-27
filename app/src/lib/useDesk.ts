/** A page and its desk (`desk.ts`): the acts it hands over, and the figures it reads for the desk's version. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useOptionalWorkspaceId } from '../app/workspace';
import type { AllRows } from '../components/TableList';
import { isErr, type Err } from './client';
import { useClient } from './client-context';
import { deskOf, type Act, type Desk, type End, type Now, type Put } from './desk';

/** `of`: the book, for a part that is handed it. */
export function useDesk(kind: string, id: string, of?: string): Desk {
  const client = useClient();
  const here = useOptionalWorkspaceId();
  const book = of ?? here ?? '';
  return useMemo(() => deskOf(client, { book, kind, id }), [client, book, kind, id]);
}
export const useDeskNow = (desk: Desk): Now => useSyncExternalStore(desk.subscribe, desk.now);

/** No answer came, or the engine asks to try again: what stands stays. Any other refusal is an answer. */
export const notRead = (e: Err): boolean => e.error === 'transport_error' || e.retryable === true;

export interface DeskRead<T> {
  /** The answer to this very question, of this desk; it stays while it is read again. */
  value: T | null;
  /** The first answer is on its way, or a newer one. */
  reading: boolean;
  /** Refused; or, beside a value, that a newer one could not be read. */
  error: Err | null;
  again: () => void;
}
/**
 * One figure (or several that belong together) read for the desk's version. `question` null asks nothing; `ask` asks exactly
 * what `question` says. An answer to an older version, another question or another record's desk is dropped. An act waits
 * until its page has read, unless `waits` is false: a long list, whose figures stand elsewhere.
 * `carries` names the parts of the record this answer holds: what was stored there before it was asked is read back with it.
 */
export function useDeskRead<T>(desk: Desk, question: string | null, ask: () => Promise<T | Err>, waits = true, carries?: (part: string) => boolean): DeskRead<T> {
  const [held, setHeld] = useState<{ desk: Desk; question: string | null; value: T | null; error: Err | null; reading: boolean } | null>(null);
  const how = useRef(ask);
  how.current = ask;
  const parts = useRef(carries);
  parts.current = carries;
  const now = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  // Whoever waits for a read waits until it is drawn: a form that goes with its figures is gone by then.
  const undrawn = useRef<(() => void)[]>([]);
  useEffect(() => {
    for (const drawn of undrawn.current.splice(0)) drawn();
  }, [held]);
  useEffect(() => {
    if (question === null) return undefined;
    let live = true;
    let turn = 0;
    let newest: Promise<boolean> = Promise.resolve(true);
    const put = (to: { value?: T | null; error: Err | null; reading: boolean }) =>
      setHeld((was) => ({ desk, question, value: was?.desk === desk && was.question === question ? was.value : null, ...to }));
    const read = (): Promise<boolean> => {
      const mine = (turn += 1);
      setHeld((was) => (was?.desk === desk && was.question === question ? { ...was, reading: true } : { desk, question, value: null, error: null, reading: true }));
      const back = desk.typed.stored().filter((w) => parts.current?.(w.part) === true);
      newest = how
        .current()
        .catch((): Err => ({ ok: false, error: 'transport_error' }))
        .then((answer) => {
          if (!live) return true;
          if (mine !== turn) return newest;
          // Let go of only here, where the answer comes onto the page: one that is dropped or lost carried nothing back.
          if (!isErr(answer as Err)) {
            desk.typed.read(back);
            put({ value: answer as T, error: null, reading: false });
          } else if (notRead(answer as Err)) put({ error: answer as Err, reading: false });
          else put({ value: null, error: answer as Err, reading: false });
          return new Promise<boolean>((drawn) => undrawn.current.push(() => drawn(!isErr(answer as Err) || !notRead(answer as Err))));
        });
      return newest;
    };
    now.current = read;
    void read();
    const leave = desk.reads(waits ? read : () => (void read(), Promise.resolve(true)));
    return () => {
      live = false;
      leave();
    };
  }, [desk, question, waits]);
  const mine = held !== null && held.desk === desk && held.question === question && question !== null ? held : null;
  return { value: mine?.value ?? null, error: mine?.error ?? null, reading: question !== null && (mine === null || mine.reading), again: useCallback(() => void now.current(), []) };
}

/**
 * A list that comes in pages (`useAllRows`, whose `read` changes with the desk's version). Read again, the rows that stood stay
 * until the new ones are all in, and also when they do not come: then `failed` says why. One question per drawing.
 */
export function useKeptRows<Row>(all: AllRows<Row>): AllRows<Row> & { failed: Err | null } {
  const kept = useRef<readonly Row[] | null>(null);
  // Read to its end, or as far as such a list is read at all.
  const whole = all.error === undefined && !all.loading && !all.loads.reading && all.loads.retry === null;
  if (whole) kept.current = all.rows;
  else if (all.error !== undefined && !notRead(all.error)) kept.current = null;
  if (whole || kept.current === null) return { ...all, failed: null };
  return {
    ...all,
    rows: kept.current,
    loading: false,
    error: undefined,
    loads: { ...all.loads, complete: true, total: kept.current.length, retry: null },
    failed: all.loads.reading ? null : (all.error ?? { ok: false, error: 'transport_error' }),
  };
}

export type Ended = 'done' | 'stays' | 'refused';
export interface Doing {
  /** This act runs. */
  busy: boolean;
  /** This act or another one of the record: until it ends, this one rests. */
  rests: boolean;
  /** Why not, for the form it belongs to. */
  error: Err | null;
  setError: (e: Err | null) => void;
  /** Answers how it ended while its form still stands; null when the form is gone or another act runs. */
  run: (act: Omit<Act, 'stands'>) => Promise<Ended | null>;
}
/** Whether whoever asked is still on the screen. */
function useHere(): { readonly current: boolean } {
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  return here;
}
/** Something of a page that is written without resting the others (`Desk.beside`). Answers how it ended, once the page has read again. */
export function useBeside(desk: Desk): (act: Omit<Act, 'stands'>) => Promise<End> {
  const here = useHere();
  return useCallback((act) => desk.beside({ ...act, stands: () => here.current }), [desk, here]);
}
/** Values typed on a page (`Desk.put`). `stands`: whether their field can still say why not, when that is more than the page. */
export function usePut(desk: Desk): (put: Put) => ReturnType<Desk['put']> {
  const here = useHere();
  return useCallback((put) => desk.put({ ...put, stands: () => here.current && (put.stands?.() ?? true) }), [desk, here]);
}
/** One act of a page, handed to the desk. A refusal is said here while this form stands, else at the desk. */
export function useAct(desk: Desk): Doing {
  const { busy: rests } = useDeskNow(desk);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const here = useHere();
  const run = useCallback(
    async (act: Omit<Act, 'stands'>): Promise<Ended | null> => {
      const ran = desk.run({ ...act, stands: () => here.current });
      if (desk.now().busy) setBusy(true);
      setError(null);
      const end: End | null = await ran;
      if (!here.current) return null;
      setBusy(false);
      if (end === null) return null;
      if ('refused' in end) setError(end.refused);
      return 'refused' in end ? 'refused' : 'stays' in end ? 'stays' : 'done';
    },
    [desk, here],
  );
  return { busy, rests, error, setError, run };
}
