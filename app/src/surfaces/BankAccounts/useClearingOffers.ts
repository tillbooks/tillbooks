/**
 * A42 §18: the offered entries of every source, for the two pages that name the rest themselves
 * (`settlement.clearing_left_pendenz`): `book`, the row in Pendenzen, and `account`, the mark at the account in Konten.
 * One line is open at a time. The booking is `useClearingMove`, as in the template.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useClearingMove, useEntryWords, useLeftWords, type ClearingMove, type LeftLine, type Transfer } from './useClearingMove';

export interface Offer extends LeftLine {
  system: string;
  processor: string;
  accountId: string;
  accountName: string;
  transfer: Transfer;
  to: { accountId: string; accountNumber: string | null; accountName: string; balanceMinor: number };
}
interface Answer {
  currency: string;
  where: string;
  offers: Offer[];
}

export const offerId = (o: { system: string; processor: string; accountNumber: string }): string => JSON.stringify([o.system, o.processor, o.accountNumber]);
export const numberIn = (offer: Offer, accountId: string): string => (accountId === offer.accountId ? offer.accountNumber : (offer.to.accountNumber ?? ''));

export interface ClearingOffers extends ClearingMove<Offer> {
  /** null: not read yet. */
  offers: readonly Offer[] | null;
  currency: string;
  /** They could not be read: the page names nothing itself. */
  failed: boolean;
  open: string | null;
  toggle: (id: string) => void;
  words: (offer: Offer) => string;
  /** The entry on hover of its button. */
  entry: (offer: Offer) => string;
  /** On the way to the locked period: the open line stands open again on the way back. */
  leave: () => void;
}

/** The line that was open when its page was left for the Abschluss: open again on the next arrival, once. */
let left: { at: string; open: string } | null = null;

/** Read again whenever `version` changes; not at all while `wanted` is false. `reload` reads the page after the books changed. */
export function useClearingOffers({ workspaceId, title, place, wanted, version, reload }: {
  workspaceId: string | null;
  title: string;
  place: 'book' | 'account';
  wanted: boolean;
  version: unknown;
  reload: () => Promise<void>;
}): ClearingOffers {
  const client = useClient();
  const leftWords = useLeftWords();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [failed, setFailed] = useState(false);
  const at = `${workspaceId}:${place}`;
  const [open, setOpen] = useState<string | null>(() => (left?.at === at ? left.open : null));

  const ask = useCallback(async (): Promise<Answer | Err> => {
    const { body } = await client.call('settlement_clearing_question', { workspaceId });
    return isErr(body) ? body : (body as unknown as Answer);
  }, [client, workspaceId]);

  // Another company: nothing of the last one stays.
  const company = useRef(workspaceId);
  useEffect(() => {
    left = null;
    if (company.current === workspaceId) return;
    company.current = workspaceId;
    setAnswer(null);
    setFailed(false);
    setOpen(null);
  }, [workspaceId]);
  useEffect(() => {
    if (!wanted || workspaceId === null) return undefined;
    let stale = false;
    void ask().then((now) => {
      if (stale) return;
      setFailed(!('offers' in now));
      if ('offers' in now) setAnswer(now as Answer);
    });
    return () => {
      stale = true;
    };
  }, [ask, wanted, workspaceId, version]);

  const entryWords = useEntryWords();
  const linesOf = (a: Answer): Offer[] => (a.where === place ? a.offers : []);
  const words = (offer: Offer) => leftWords(offer, answer?.currency ?? '', (id) => numberIn(offer, id));
  const act = useClearingMove<Answer, Offer>({
    workspaceId,
    title,
    idOf: offerId,
    ask,
    linesOf,
    words,
    put: (now, line) => {
      setAnswer((was) => now ?? (was === null ? was : { ...was, offers: was.offers.filter((o) => offerId(o) !== offerId(line)) }));
      // An open line that is booked stays noted as open: taken back, it stands there as it was.
      return reload();
    },
  });
  const { clear } = act;
  const toggle = useCallback(
    (id: string) => {
      setOpen((was) => (was === id ? null : id));
      clear();
    },
    [clear],
  );
  return { ...act, offers: answer === null || failed ? null : linesOf(answer), currency: answer?.currency ?? '', failed, open, toggle, words, entry: (offer) => entryWords(offer.transfer, (id) => numberIn(offer, id)), leave: () => {
      left = open === null ? null : { at, open };
    } };
}
