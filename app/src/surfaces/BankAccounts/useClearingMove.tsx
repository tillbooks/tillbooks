/**
 * A42 §18: moving what is left on an old clearing account, one act wherever it is offered: in the booking template, on the
 * row in Pendenzen and at the account in Konten (`settlement.clearing_left_pendenz`). What is booked is what the line says,
 * only by its button, only while the money still stands there, and «Rückgängig» takes it back on the entry's own day.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { formatDate, formatMoney, useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { WarnTriangleGlyph } from '../../components/icons';
import { refusalText } from '../../components/states';
import { Tooltip } from '../../components/Tooltip';
import { useBackHere } from '../../components/SurfaceHeader';
import { useUndoToast } from '../../components/UndoToast';
import { announceAttentionChanged } from '../Attention/attentionSummary';
import './useClearingMove.css';

export interface Transfer {
  date: string;
  lines: { account: string; debit?: number; credit?: number }[];
}
/** What stands on an account given up, and the entry that would move it. */
export interface LeftLine {
  accountNumber: string;
  balanceMinor: number;
  transfer: Transfer | null;
}

const refusedBy = (answer: object): answer is Err => 'ok' in answer && answer.ok === false;

/** The page that opens the locked period again. */
const closingOf = (refusal: Err): string => (typeof refusal['period'] === 'string' ? `/abschluss?period=${refusal['period']}` : '/abschluss');

/** From which account to which, as the entry says it: account ids. */
export function wayOf(transfer: Transfer | null): { from: string; to: string } | null {
  const to = transfer?.lines.find((x) => x.debit !== undefined);
  const off = transfer?.lines.find((x) => x.credit !== undefined);
  return to === undefined || off === undefined ? null : { from: off.account, to: to.account };
}

/** «CHF 245.00 von 1095 auf 1096, 15.12.2026», or the balance alone where no entry is offered. */
export function useLeftWords(): (l: LeftLine, currency: string, numberOf: (accountId: string) => string) => string {
  const { t } = useI18n();
  return (l, currency, numberOf) => {
    const way = wayOf(l.transfer);
    return l.transfer === null || way === null
      ? t('settlementTemplate.from.stays', { amount: formatMoney(l.balanceMinor, currency), account: l.accountNumber })
      : t('settlementTemplate.from.left', { amount: formatMoney(Math.abs(l.balanceMinor), currency), from: numberOf(way.from), to: numberOf(way.to), date: formatDate(l.transfer.date) });
  };
}

export interface ClearingMove<L extends LeftLine> {
  /** An entry is on its way: every «Umbuchen» waits. */
  booking: boolean;
  move: (line: L) => Promise<void>;
  /** What the books said to the last click, and to which line. `to` leads to the locked period. */
  refused: { id: string; text: string; to: string | null } | null;
  /** The person turned to the line again: what was refused there has been read. */
  clear: () => void;
  forget: () => void;
  toast: ReactNode;
}

/**
 * `Answer` is what the page reads (`settlement_clearing_question`), `L` one line of it.
 *  - `ask` reads it again: null when nobody can say (the page says why), or the refusal, which then stands at the line;
 *  - `put` shows an answer after the books changed, or without one takes the line away that was just dealt with, and reads the page again.
 */
export function useClearingMove<Answer extends object, L extends LeftLine>({ workspaceId, title, idOf, ask, linesOf, words, put }: {
  workspaceId: string | null;
  /** The page's name, for the way back from the Abschluss. */
  title: string;
  idOf: (line: L) => string;
  ask: () => Promise<Answer | Err | null>;
  linesOf: (answer: Answer) => readonly L[];
  words: (line: L) => string;
  put: (answer: Answer | null, line: L) => Promise<void> | void;
}): ClearingMove<L> {
  const { t } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  const here = useBackHere(title);
  const [booking, setBooking] = useState(false);
  const [refused, setRefused] = useState<ClearingMove<L>['refused']>(null);
  const { say, refuse, forget, reset: silence, toast } = useUndoToast('card', { keys: false });
  // One key per transfer shown: an answer that got lost and a second click book it once.
  const moveKey = useRef(crypto.randomUUID());
  /** The line whose last answer got lost, until the books can be read again: nobody knows whether they took it. */
  const lost = useRef<string | null>(null);
  /** Another company, or the page left: a late answer says nothing there. */
  const company = useRef<string | null>(workspaceId);
  useEffect(() => {
    company.current = workspaceId;
    setBooking(false);
    setRefused(null);
    lost.current = null;
    silence();
  }, [workspaceId, silence]);

  /** After an act: what is left now. When nobody can say, the entry that was just dealt with is not offered a second time. */
  const again = async (line: L) => {
    const answer = await ask();
    if (company.current !== workspaceId) return;
    announceAttentionChanged();
    await put(answer === null || refusedBy(answer) ? null : answer, line);
  };

  const move = async (line: L) => {
    if (line.transfer === null || workspaceId === null || booking) return;
    const { date, lines } = line.transfer;
    const id = idOf(line);
    setBooking(true);
    setRefused(null);
    // Somebody else may have booked it, or an earlier click's answer may have got lost: only money that still stands there is moved. What is
    // booked is what the line says: a month locked meanwhile is refused and said, never booked on another day unseen.
    const now = await ask();
    if (company.current !== workspaceId) return;
    if (now === null || refusedBy(now)) {
      if (now !== null) setRefused({ id, text: lost.current === id ? t('settlementTemplate.from.unsure') : refusalText(t, now), to: null });
      return setBooking(false);
    }
    if (lost.current === id) lost.current = null;
    const still = linesOf(now).find((l) => idOf(l) === id);
    if (still === undefined || JSON.stringify(still.transfer?.lines) !== JSON.stringify(lines)) {
      moveKey.current = crypto.randomUUID();
      announceAttentionChanged();
      await put(now, line);
      if (company.current === workspaceId) setBooking(false);
      return;
    }
    const { body } = await client.call('post_entry', {
      workspaceId,
      date,
      lines,
      source: 'manual',
      description: t('settlementTemplate.from.entry', { account: line.accountNumber }),
      idempotencyKey: `clearing-left-${moveKey.current}-${line.accountNumber}`,
    });
    if (company.current !== workspaceId) return;
    if (isErr(body) && body.error === 'transport_error') {
      // The answer got lost: whether the books took it, only they can say. The same entry still offered: they did not. Anything else proves
      // nothing (another booking or a setting takes a line away too), so the page shows what stands now and says that it does not know.
      const after = await ask();
      if (company.current !== workspaceId) return;
      if (after === null || refusedBy(after)) {
        lost.current = id;
        setRefused({ id, text: t('settlementTemplate.from.unsure'), to: null });
        return setBooking(false);
      }
      if (JSON.stringify(linesOf(after).find((l) => idOf(l) === id)?.transfer?.lines) !== JSON.stringify(lines)) {
        moveKey.current = crypto.randomUUID();
        refuse(t('settlementTemplate.from.unsure'));
        announceAttentionChanged();
        await put(after, line);
        if (company.current === workspaceId) setBooking(false);
        return;
      }
    }
    if (isErr(body)) {
      const isLocked = body.error === 'period_locked';
      setRefused({ id, text: refusalText(t, body, isLocked ? { keys: { period_locked: 'settlementTemplate.from.locked' } } : {}), to: isLocked ? closingOf(body) : null });
      return setBooking(false);
    }
    moveKey.current = crypto.randomUUID();
    const { entryId } = body as unknown as { entryId: string };
    say(t('settlementTemplate.from.moved', { what: words(line) }), async () => {
      const back = await client.call('reverse_entry', { workspaceId, entryId, date, idempotencyKey: `clearing-left-back-${entryId}` });
      // Another company is on the page: nothing about this one is said there.
      if (company.current !== workspaceId) return 'gone';
      if (isErr(back.body)) {
        // Taken back another way meanwhile: nothing is left to undo.
        if (back.body.error === 'already_reversed') {
          await again(line);
          return 'gone';
        }
        // Its answer got lost: the page shows what stands now, and the journal says whether it was taken back.
        if (back.body.error === 'transport_error') {
          await again(line);
          if (company.current !== workspaceId) return 'gone';
          refuse(t('settlementTemplate.from.unsure'));
          return false;
        }
        const to = closingOf(back.body);
        refuse(
          refusalText(t, back.body, { keys: { period_locked: 'settlementTemplate.from.lockedBack' } }),
          back.body.error === 'period_locked' ? { label: t('settlementTemplate.from.openClosing'), run: () => navigate(to, { state: here }) } : undefined,
        );
        return false;
      }
      await again(line);
      return true;
    });
    // The button waits until the new answer stands: a second click would book the entry twice.
    await again(line);
    if (company.current === workspaceId) setBooking(false);
  };

  return { booking, move, refused, clear: useCallback(() => setRefused(null), []), forget, toast };
}

/** «1096 an 1095, 15.12.2026»: the entry as a bookkeeper writes it. */
export function useEntryWords(): (transfer: Transfer | null, numberOf: (accountId: string) => string) => string {
  const { t } = useI18n();
  return (transfer, numberOf) => {
    const way = wayOf(transfer);
    return transfer === null || way === null ? '' : t('settlementTemplate.from.entryLine', { to: numberOf(way.to), from: numberOf(way.from), date: formatDate(transfer.date) });
  };
}

/** «Umbuchen» with its entry on hover, or that this person may not book. `say` names the entry where the line beside it does not. */
export function MoveButton({ mayBook, disabled, entry, say, onMove }: { mayBook: boolean; disabled: boolean; entry: string; say?: string; onMove: () => void }) {
  const { t } = useI18n();
  if (!mayBook) return <span className="settlement-template-noright">{t('settlementTemplate.from.noRight')}</span>;
  return (
    <Tooltip content={entry === '' ? null : entry}>
      <button type="button" className="btn btn--secondary btn--sm" disabled={disabled} {...(say === undefined ? {} : { 'aria-label': `${t('settlementTemplate.from.move')}: ${say}` })} onClick={onMove}>
        {t('settlementTemplate.from.move')}
      </button>
    </Tooltip>
  );
}

/** Why the entry was not booked, at its line, with the way to the locked period. */
export function MoveRefused({ text, to, title, onLeave }: { text: string; to: string | null; title: string; onLeave?: () => void }) {
  const { t } = useI18n();
  const here = useBackHere(title);
  return (
    <p className="settlement-template-refused" role="alert">
      <WarnTriangleGlyph size={16} />
      <span>{text}</span>
      {to !== null && (
        <Link className="settlement-template-to" to={to} state={here} onClick={onLeave}>
          {t('settlementTemplate.from.openClosing')}
        </Link>
      )}
    </p>
  );
}
