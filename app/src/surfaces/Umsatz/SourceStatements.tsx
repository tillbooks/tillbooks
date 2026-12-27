/**
 * What was said about one source, in its opened row under Regeln: which days a file counts for, what it is beside another
 * source, and what its invoice numbers are. «Ändern» and «Antworten» lead to the question itself, on the figures.
 */
import { useState, type ReactNode } from 'react';

import { formatDate, useI18n } from '../../i18n';
import { useSeatNames } from '../../app/useSeatNames';
import { useClient } from '../../lib/client-context';
import { useIdempotencyKey } from '../../lib/idempotency';
import { bookDayOf } from '../../lib/bookDay';
import { isErr, type Err } from '../../lib/client';
import { Segmented } from '../../components/Segmented';
import { ClockGlyph } from '../../components/icons';
import { refusalText } from '../../components/states';
import { PageExplain } from '../../components/PageExplain';
import { whoSaid } from '../Journal/EntryNotes';
import { daysSentence, pairSentence, sourceNames } from './Offen';
import { daysKey, pairKey, sameSource, type Questions, type SourceName, type Stated } from './questions';

const NUMBERS = { ask: 'withdraw', own: 'own_numbers', till: 'till_invoices' } as const;
type Numbers = keyof typeof NUMBERS;

export function SourceStatements({ workspaceId, source, questions, onAnswer, onChanged }: { workspaceId: string; source: SourceName; questions: Questions | null; onAnswer: (key: string, change: boolean) => void; onChanged: () => void }) {
  const { t } = useI18n();
  const client = useClient();
  const seat = useSeatNames();
  const [error, setError] = useState<Err | null>(null);
  const [writes, setWrites] = useState(0);
  const key = useIdempotencyKey([workspaceId, source.system, source.processor, 'numbers', writes]);
  if (questions === null) return null;
  const names = sourceNames(questions);
  const line = (id: string, label: string, sentence: string | null, stated: Stated | null, open: () => void): ReactNode => (
    <div key={id} className="umsatz-rule-line">
      <span className="umsatz-dim">{label}</span>
      <span>
        {sentence === null ? (
          <span className="umsatz-booked umsatz-q__wait">
            <ClockGlyph size={16} />
            {t('umsatz.open.waits')}
          </span>
        ) : (
          sentence
        )}
        {stated === null ? null : <span className="umsatz-dim"> {[whoSaid(seat(stated.actor), t), formatDate(bookDayOf(stated.at))].filter((x) => x !== '').join(', ')}</span>}
      </span>
      <button type="button" className="umsatz-link" aria-label={`${label}: ${t(sentence === null ? 'umsatz.open.rule.answer' : 'umsatz.open.rule.change')}`} onClick={open}>
        {t(sentence === null ? 'umsatz.open.rule.answer' : 'umsatz.open.rule.change')}
      </button>
    </div>
  );
  const views = questions.readings.filter((v) => sameSource(v, source));
  const days = views.flatMap((v) =>
    v.readings.flatMap((r) => {
      const asks = v.asks.includes(r.reading);
      if (!asks && r.statement === null) return [];
      return [line(r.reading, t('umsatz.open.rule.days'), asks ? null : daysSentence(t, v, r.reading, r.statement as Stated), asks ? null : r.statement, () => onAnswer(daysKey(v, r.reading), !asks))];
    }),
  );
  const pairs = questions.pairs.pairs.flatMap((p) => {
    if (!sameSource(p.source, source) && !sameSource(p.other, source)) return [];
    if (p.statement === null && !p.held) return [];
    const other = sameSource(p.source, source) ? p.other : p.source;
    return [line(pairKey(p.source, p.other), t('umsatz.open.rule.pair', { other: names(other) }), p.statement === null ? null : pairSentence(t, names, p.statement, p.source, p.other), p.statement, () => onAnswer(pairKey(p.source, p.other), p.statement !== null))];
  });
  const sales = questions.sales.find((s) => sameSource(s, source));
  const numbers: Numbers = sales?.numbers === 'own_numbers' ? 'own' : sales?.numbers === 'till_invoices' ? 'till' : 'ask';
  const setNumbers = async (next: Numbers) => {
    const { body } = await client.call('state_settlement_numbers', { workspaceId, system: source.system, processor: source.processor, answer: NUMBERS[next], idempotencyKey: `${key}:${next}` });
    if (isErr(body)) return setError(body);
    setError(null);
    setWrites((n) => n + 1);
    onChanged();
  };
  const label = t('umsatz.open.rule.numbers');
  return (
    <div className="umsatz-rule-lines">
      {days}
      {pairs}
      <div className="umsatz-rule-line">
        <span className="umsatz-dim">{label}</span>
        <span>
          <Segmented label={label} value={numbers} onChange={(v) => void setNumbers(v)} options={(['ask', 'own', 'till'] as const).map((v) => ({ value: v, label: t(`umsatz.open.rule.${v}`) }))} />
        </span>
        <PageExplain of="shopNumbers" help={{ label: label, title: label }} />
      </div>
      {error === null ? null : (
        <p className="status-line status-error" role="alert">
          {refusalText(t, error, { own: 'umsatz.open.refusal' })}
        </p>
      )}
    </div>
  );
}
