/**
 * «Beantwortet», one folded line at the end of the page: the standing answers «Keine MWST» for bookings of this period, who
 * gave them and when, each taken back in one press. TILL then asks again.
 */
import { useState } from 'react';

import { useSeatNames } from '../../app/useSeatNames';
import { ChevronDownGlyph, ChevronRightGlyph, StatusSuccessGlyph, VOCABULARY } from '../../components/icons';
import { formatDate, useT } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { CAP, useCan } from '../../lib/capabilities';
import { textOf, type Answered, type ReviewEntry } from './model';
import { once, own } from './ReviewList';
import { dayOfMonth, figure } from './words';

const UndoGlyph = VOCABULARY.restore.glyph;

export function ReviewAnswered({ answered, entries, currency, readOnly, busy, onTakeBack }: {
  answered: readonly Answered[];
  entries: readonly ReviewEntry[];
  currency: string;
  readOnly: boolean;
  /** Of the statements an act runs on. */
  busy: ReadonlySet<string>;
  onTakeBack: (answer: Answered) => void;
}) {
  const t = useT();
  const seatName = useSeatNames();
  const canPost = useCan(CAP.post);
  const [open, setOpen] = useState(false);
  if (answered.length === 0) return null;
  const byId = new Map(entries.map((e) => [e.entryId, e]));
  const ids = new Set(answered.flatMap((a) => a.entryIds));
  const sum = answered.reduce((total, a) => total + a.totalMinor, 0);
  const nameOf = (a: Answered): string => {
    if (a.supplierHidden) return t('review.code.nameHidden');
    const entry = byId.get(a.entryId);
    return (a.scope === 'supplier' ? a.supplier : entry === undefined ? null : textOf(entry, t('review.reversal'))) ?? t('review.noText');
  };
  return (
    <div className="rv-answered">
      <div className="rv-group" onClick={() => setOpen((o) => !o)}>
        <span className="rv-group-name">
          <button type="button" className="rv-group-button" aria-expanded={open} onClick={own(() => setOpen((o) => !o))}>
            <StatusSuccessGlyph size={16} />
            <span className="rv-group-word">{t('review.code.answered')}</span>
            <span className="rv-num rv-dim">{ids.size}</span>
          </button>
          <span className="rv-num rv-group-sum"><span className="rv-cur">{currency} </span>{figure(sum)}</span>
        </span>
        <span className="rv-group-acts">{open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}</span>
      </div>
      {open && (
        <ul className="rv-answers" aria-label={t('review.code.answered')}>
          {answered.map((a) => {
            const entry = byId.get(a.entryId);
            const name = nameOf(a);
            const who = seatName(a.by).label;
            return (
              <li key={a.statementId} className="rv-answer">
                <span className="rv-cut" title={name}>{name}</span>
                <span className="rv-answer-for">
                  {a.scope === 'supplier' ? t('review.code.for', { account: `${a.account?.number ?? ''} ${a.account?.name ?? ''}`.trim() }) : t('review.code.forOne')}
                  {', '}
                  <span className="rv-num">{a.scope === 'supplier' ? t(a.entryIds.length === 1 ? 'review.code.booking' : 'review.code.bookings', { count: a.entryIds.length }) : entry === undefined ? '' : dayOfMonth(entry.date)}</span>
                </span>
                <span className="rv-num rv-end">{figure(a.totalMinor)}</span>
                <span className="rv-dim rv-answer-by">{[who, formatDate(bookDayOf(a.at))].filter((w) => w !== '').join(', ')}</span>
                {canPost && !readOnly && (
                  <button type="button" className="btn btn--ghost btn--sm" disabled={busy.has(a.statementId)} aria-label={t('review.code.takeBackOf', { name })} onKeyDown={once} onClick={own(() => onTakeBack(a))}>
                    <UndoGlyph size={16} />
                    {t('review.code.takeBack')}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
