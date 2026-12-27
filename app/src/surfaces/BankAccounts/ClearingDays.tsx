/**
 * A42 §18, «gilt ab»: from which day a source's clearing account counts, inside the booking template. Nothing shows until
 * there is something to say:
 *  - the account was changed and the one before was in use: one field with the day TILL proposes, and «Übernehmen»;
 *  - it was changed before days were kept: the accounts with their proposed days, and «Übernehmen»;
 *  - after a change: what is left on the old account, as the entry that would move it, booked only by its button and taken
 *    back with «Rückgängig»; and a bank rule that still books on the old account.
 * Without the right to book the entry stands with «Kein Recht zu buchen», and nothing asks for a day.
 * `settlement_clearing_question` answers all of it; nothing is worked out here.
 */
import { useCallback, useEffect, useId, useState } from 'react';

import { formatDate, formatMoney, useI18n } from '../../i18n';
import { formatMonth } from '../../lib/format';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { DateField } from '../../components/DateField';
import { Select } from '../../components/Select';
import { StatusWarnGlyph } from '../../components/icons';
import { ErrorBanner, refusalText } from '../../components/states';
import { MoveButton, MoveRefused, useClearingMove, useEntryWords, useLeftWords, type LeftLine } from './useClearingMove';

export const CLEARING_REFUSALS = ['clearing_from_required', 'clearing_days_required', 'clearing_days_not_rising', 'clearing_days_last', 'clearing_account_is_bank'] as const;
/** The two that ask for a day instead of refusing the account. */
export const ASKS_FOR_A_DAY: readonly string[] = ['clearing_from_required', 'clearing_days_required'];

/** What `set_settlement_template` takes beside the account. */
export interface DaysTaken {
  clearingFrom?: string;
  clearingDays?: { accountId: string; from?: string }[];
}

interface DayRow {
  accountId: string;
  accountNumber: string | null;
  from: string | null;
}
interface Question {
  currency: string;
  asks: boolean;
  from: string | null;
  confirmed: boolean;
  then: DayRow[];
  closedPeriods: { period: string; payoutsMinor: number; thenMinor: number }[];
  /** `label` is null for somebody without the right to see the bank rules. */
  rules: { id: string; label: string | null; accountNumber: string }[];
  left: (LeftLine & { why: string | null; heldByOther?: true })[];
}

const BEGINNING = 'beginning';
const OTHER = 'other';

export function ClearingDays({ workspaceId, system, processor, next, numberOf, version, busy, mayBook = true, saidBeside, onTake, onMoved }: {
  workspaceId: string;
  system: string;
  processor: string;
  /** The account that was picked and waits for its day; undefined: the one the source has. */
  next?: string;
  numberOf: (accountId: string) => string;
  /** Ask again when this changes. */
  version: number;
  busy: boolean;
  mayBook?: boolean;
  /** The line the page shows for its other acts: a new one replaces the line of the booking. */
  saidBeside?: unknown;
  onTake: (days: DaysTaken) => void;
  /** The books changed: the entry was booked, or taken back. */
  onMoved?: () => void;
}) {
  const { t, locale } = useI18n();
  const client = useClient();
  const id = useId();
  const [q, setQ] = useState<Question | null>(null);
  const [proposed, setProposed] = useState<string | null>(null);
  const [choice, setChoice] = useState<string>('');
  const [day, setDay] = useState('');
  const [rows, setRows] = useState<DayRow[] | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const read = useCallback(
    async (more: Record<string, unknown> = {}): Promise<Question | Err> => {
      const { body } = await client.call('settlement_clearing_question', { workspaceId, system, processor, ...(next === undefined ? {} : { clearingAccountId: next }), ...more });
      return isErr(body) ? body : (body as unknown as Question);
    },
    [client, workspaceId, system, processor, next],
  );
  const ask = useCallback(
    async (more?: Record<string, unknown>): Promise<Question | null> => {
      const answer = await read(more);
      if (!('error' in answer)) return answer;
      // A source without a template has no clearing account to ask about.
      if (answer.error !== 'settlement_template_missing') setError(answer);
      return null;
    },
    [read],
  );

  useEffect(() => {
    let stale = false;
    setError(null);
    void ask().then((answer) => {
      if (stale || answer === null) return;
      setQ(answer);
      setProposed(answer.from);
      setChoice(answer.from ?? BEGINNING);
      setDay(answer.from ?? '');
      setRows(answer.confirmed ? null : answer.then);
    });
    return () => {
      stale = true;
    };
  }, [ask, version]);

  const leftWords = useLeftWords();
  const entryWords = useEntryWords();
  const words = (l: LeftLine) => leftWords(l, q?.currency ?? '', numberOf);
  const { booking, move, refused, forget, toast } = useClearingMove<Question, Question['left'][number]>({
    workspaceId,
    title: t('umsatz.title'),
    idOf: (l) => l.accountNumber,
    // What cannot be read here is said at the line: after a lost answer the banner's «nichts geändert» could be untrue.
    ask: () => {
      setError(null);
      return read();
    },
    linesOf: (answer) => answer.left,
    words,
    put: (answer, line) => {
      setQ((was) => answer ?? (was === null ? was : { ...was, left: was.left.filter((l) => l.accountNumber !== line.accountNumber) }));
      onMoved?.();
    },
  });
  // Another act on the page has its own line, with its own way back.
  useEffect(() => forget(), [forget, version]);
  useEffect(() => {
    if (saidBeside !== undefined) forget();
  }, [forget, saidBeside]);

  const from = choice === OTHER ? day : choice;
  // Another day than the proposed one can change the payouts of a locked period, and «from the beginning» lets go of an account that has
  // money on it: both are said before it is taken.
  useEffect(() => {
    if (next === undefined || proposed === null || from === '' || q?.confirmed !== true) return;
    let stale = false;
    void ask({ clearingFrom: from }).then((answer) => {
      if (!stale && answer !== null) setQ((was) => (was === null ? was : { ...was, closedPeriods: answer.closedPeriods, left: answer.left }));
    });
    return () => {
      stale = true;
    };
  }, [ask, next, proposed, from, q?.confirmed]);

  const banner = error === null ? null : <ErrorBanner message={refusalText(t, error, { own: 'settlementTemplate.refusal', known: CLEARING_REFUSALS })} />;
  if (q === null) return banner;
  const take = (enabled: boolean, days: DaysTaken) => (
    <button type="button" className="btn btn--secondary btn--sm" disabled={busy || !enabled} onClick={() => onTake(days)}>
      {t('settlementTemplate.from.take')}
    </button>
  );

  if (mayBook && !q.confirmed && rows !== null && rows.length > 1) {
    const complete = rows.every((r, i) => i === 0 || (r.from !== null && r.from !== '' && (i === 1 || r.from > (rows[i - 1]?.from ?? ''))));
    return (
      <div className="settlement-template-days" role="group" aria-label={t('settlementTemplate.from.label')}>
        {banner}
        {rows.map((r, i) => (
          <div key={r.accountId + String(i)} className="settlement-template-day">
            <span>{i === 0 ? t('settlementTemplate.from.label') : ''}</span>
            <div className="settlement-template-way">
              <span className="settlement-template-number">{numberOf(r.accountId)}</span>
              {i === 0 ? (
                <span>{t('settlementTemplate.from.beginning')}</span>
              ) : (
                <DateField ariaLabel={`${numberOf(r.accountId)}: ${t('settlementTemplate.from.label')}`} value={r.from ?? ''} disabled={busy} onChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, from: v } : x)))} />
              )}
              {i === rows.length - 1 && take(complete, { clearingDays: rows.map((x, j) => ({ accountId: x.accountId, ...(j === 0 || x.from === null ? {} : { from: x.from }) })) })}
            </div>
          </div>
        ))}
      </div>
    );
  }

  // Money on an account another source has today and keeps is that source's business.
  const left = q.left.filter((l) => l.heldByOther !== true);
  if (next !== undefined) {
    if (!q.asks || proposed === null) return banner;
    return (
      <div className="settlement-template-days">
        {banner}
        <div className="settlement-template-day">
          <span id={`${id}-from`}>{t('settlementTemplate.from.label')}</span>
          <div className="settlement-template-way">
          <Select
            ariaLabel={t('settlementTemplate.from.label')}
            value={choice}
            disabled={busy}
            options={[
              { value: proposed, label: formatDate(proposed) },
              { value: BEGINNING, label: t('settlementTemplate.from.beginning') },
              { value: OTHER, label: t('settlementTemplate.from.other') },
            ]}
            onChange={setChoice}
          />
          {choice === OTHER && <DateField ariaLabel={t('settlementTemplate.from.day')} value={day} disabled={busy} onChange={(v) => setDay(v ?? '')} />}
          {take(from !== '', { clearingFrom: from })}
          </div>
        </div>
        {q.closedPeriods.map((p) => (
          <p key={p.period} className="settlement-template-said settlement-template-said--warn">
            <span>
              <StatusWarnGlyph size={16} />
              {t('settlementTemplate.from.closed', { period: p.period.length === 7 ? formatMonth(p.period, locale) : p.period, before: formatMoney(p.payoutsMinor, q.currency), after: formatMoney(p.thenMinor, q.currency) })}
            </span>
          </p>
        ))}
        {from === BEGINNING &&
          left.map((l) => (
            <p key={l.accountNumber} className="settlement-template-said">
              <span>{t('settlementTemplate.from.stays', { amount: formatMoney(l.balanceMinor, q.currency), account: l.accountNumber })}</span>
            </p>
          ))}
      </div>
    );
  }

  if (left.length === 0 && q.rules.length === 0)
    return (
      <>
        {banner}
        {toast}
      </>
    );
  return (
    <div className="settlement-template-days">
      {banner}
      {left.map((l) => (
        <div key={l.accountNumber} className="settlement-template-day">
          <div className="settlement-template-way">
            <span className="settlement-template-left">{words(l)}</span>
            {l.transfer !== null && <MoveButton mayBook={mayBook} disabled={booking || busy} entry={entryWords(l.transfer, numberOf)} onMove={() => void move(l)} />}
            {refused?.id === l.accountNumber && <MoveRefused text={refused.text} to={refused.to} title={t('umsatz.title')} />}
          </div>
        </div>
      ))}
      {q.rules.map((r) => (
        <p key={r.id} className="settlement-template-said">
          <span>{r.label === null ? t('settlementTemplate.from.ruleHidden', { account: r.accountNumber }) : t('settlementTemplate.from.rule', { rule: r.label, account: r.accountNumber })}</span>
        </p>
      ))}
      {toast}
    </div>
  );
}
