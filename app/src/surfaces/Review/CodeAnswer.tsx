/**
 * The answer to «Ohne MWST-Code», in the opened booking (the owner's pick of 24.12.2026): no MWST for this booking, no MWST
 * for everyone the bank paid under this name on this account, or the correction in the Journal. Income is only corrected.
 */
import { Link } from 'react-router-dom';

import { VOCABULARY } from '../../components/icons';
import { useT } from '../../i18n';
import { entryHref } from '../../lib/addresses';
import { CAP, useCan } from '../../lib/capabilities';
import { OffButton } from '../OpenItems/OffButton';
import type { CodeQuestion } from './model';
import { once, own } from './ReviewList';

const EditGlyph = VOCABULARY.edit.glyph;

/** What a word «Keine MWST» is said for: this booking, or its payee on one account. */
export interface CodeWord {
  accountId: string | null;
}

export function CodeAnswer({ entryId, question, busy, onAnswer }: { entryId: string; question: CodeQuestion; busy: boolean; onAnswer: (word: CodeWord) => void }) {
  const t = useT();
  const canPost = useCan(CAP.post);
  const { income, payee, costs } = question;
  const words: { key: string; label: string; word: CodeWord }[] = income
    ? []
    : [
        { key: 'one', label: t('review.code.one'), word: { accountId: null } },
        ...costs.filter((c) => c.always && payee !== null).map((c) => ({ key: c.accountId, label: t('review.code.always', { name: payee ?? '', account: c.number }), word: { accountId: c.accountId } })),
      ];
  if (!canPost) {
    return (
      <div className="rv-code">
        {!income && <OffButton label={t('review.code.none')} reason={t('review.code.noRight')} lock />}
        <OffButton label={t('review.code.correct')} reason={t('review.code.noRight')} lock />
      </div>
    );
  }
  return (
    <div className="rv-code">
      {words.map(({ key, label, word }) => (
        <button key={key} type="button" className="btn btn--secondary btn--sm" disabled={busy} onKeyDown={once} onClick={own(() => onAnswer(word))}>
          {label}
        </button>
      ))}
      <Link className="btn btn--secondary btn--sm" to={entryHref(entryId)}>
        <EditGlyph size={16} />
        {t('review.code.correct')}
      </Link>
    </div>
  );
}
