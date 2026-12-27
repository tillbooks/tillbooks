/**
 * One entry, opened below its row (A25 §11): why it stands out, its lines, its notes, and the acts. The posted entry is
 * read-only here; a mark, a note and an approval are review metadata, a receipt is a file beside it.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { displayRateWords } from './taxWords';
import { IconButton } from '../../components/IconButton';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { draftOf } from './noteBox';
import { CodeAnswer, type CodeWord } from './CodeAnswer';
import { once, own } from './ReviewList';
import { useSeatNames } from '../../app/useSeatNames';
import { useT, formatDate } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { entryHref } from '../../lib/addresses';
import { textOf, type ReviewEntry } from './model';
import type { OneParts } from './ReviewOne';
import { noteWords, beyondRow, reasonSentence } from './reasonWords';
import { figure } from './words';

const CommentGlyph = VOCABULARY.comment.glyph;
const FlagGlyph = VOCABULARY.flag.glyph;
const OpenGlyph = VOCABULARY.open.glyph;

export interface OpenDetail {
  lines: { id: string; account: string; name: string; debit: number; credit: number; taxCode: string | null }[];
  notes: { id: string; text: string; by: string | null; source: string; at: string }[];
  /** Taken back by their author; they stay on record and can come back. */
  withdrawn: OpenDetail['notes'];
}

export function ReviewEntryOpen({ entry, detail, failed, narrow, acts, cut, readOnly, busy, focusNote, onNoteFocused, one, receipt, onRetry, onTwin, onWrite, onNote, onFlag, onUnflag, onTakeNote, onClosing, onCodeWord }: {
  entry: ReviewEntry;
  /** Null while the lines are read. */
  detail: OpenDetail | null;
  failed: boolean;
  narrow: boolean;
  /** The row cuts its text: it stands here whole. The row itself never changes when it opens. */
  cut: boolean;
  /** The row above has no room for marking: it stands here. Every act stands once. */
  acts: boolean;
  readOnly: boolean;
  busy: boolean;
  /** The note field takes the focus, once. */
  focusNote: boolean;
  onNoteFocused: () => void;
  /** Shown alone, not under a row: its own head and acts stand with it, and nothing of its number is said again. */
  one?: OneParts;
  receipt: ReactNode;
  onRetry: () => void;
  onTwin: (entryId: string) => void;
  onWrite: (words: string) => void;
  /** Store what stands in the note field; `now` for Enter, which leaves the focus in it. */
  onNote: (now: boolean) => void;
  onFlag: () => void;
  onUnflag: () => void;
  onTakeNote: (noteId: string, withdrawn: boolean) => void;
  /** Somebody says that its cost has no MWST. */
  onCodeWord: (word: CodeWord) => void;
  /** The row closes, whatever closed it. */
  onClosing: () => void;
}) {
  const t = useT();
  const seatName = useSeatNames();
  const note = draftOf(entry.entryId);
  const { whoami, can } = useCapabilities();
  const asks = !readOnly && entry.codeQuestion !== null;
  // «Korrigieren» leads to the same place: one way there is enough.
  const corrects = asks && can(CAP.post);
  const noteRef = useRef<HTMLInputElement | null>(null);
  // Nobody is asked to save (D315): a note is stored when its field is left, and when its row closes under it.
  const closing = useRef(onClosing);
  closing.current = onClosing;
  useEffect(() => () => closing.current(), []);
  useEffect(() => {
    if (!focusNote) return;
    noteRef.current?.focus({ preventScroll: true });
    onNoteFocused();
  }, [focusNote]);

  // Under a row what the row says is not said again; alone, all of it stands here.
  const evidence = one === undefined ? beyondRow(entry, narrow, acts) : entry.status === 'approved' ? [] : entry.reasons.map((reason) => ({ reason, said: false }));

  return (
    <div className="rv-open">
      <div className="rv-open-main">
        {one?.head}
        {cut && <p className="rv-open-text">{textOf(entry, t('review.reversal'))}</p>}
        {evidence.map(({ reason, said }) => (
          <p key={reason.check} className="rv-why">
            {!said && <WarnTriangleGlyph size={16} />}
            <span title={t('review.why.by')}>{reasonSentence(t, reason, entry)}</span>
            {reason.check === 'duplicate' && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => onTwin(reason.twin.entryId)}>
                {reason.twin.number === null ? t('review.twinPlain') : t('review.twin', { number: reason.twin.number })}
              </button>
            )}
          </p>
        ))}
        {asks && entry.codeQuestion !== null && <CodeAnswer entryId={entry.entryId} question={entry.codeQuestion} busy={busy} onAnswer={onCodeWord} />}
        {failed ? (
          <p className="rv-why" role="alert">
            <span>{t('review.linesFailed')}</span>
            <button type="button" className="btn btn--ghost btn--sm" onClick={onRetry}>{t('review.retry')}</button>
          </p>
        ) : (
          <table className="rv-lines" aria-busy={detail === null}>
            <caption className="visually-hidden">{t('review.lines')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('review.col.account')}</th>
                {!narrow && <th scope="col">{t('review.col.vat')}</th>}
                <th scope="col" className="rv-end">{t('review.col.debit')}</th>
                <th scope="col" className="rv-end">{t('review.col.credit')}</th>
              </tr>
            </thead>
            <tbody>
              {(detail?.lines ?? []).map((line) => {
                const code = entry.taxCodes.find((c) => c.code === line.taxCode);
                // Beside its receipt the entry has room for the rate alone; the account says which tax it is.
                const tax = one !== undefined && !narrow && code !== undefined && code.rateBp > 0 ? `${(code.rateBp / 100).toFixed(1)} %` : displayRateWords(t, line.taxCode, entry.taxCodes);
                return (
                  <tr key={line.id}>
                    <td>
                      {line.name}
                      {narrow && tax !== '' && <span className="rv-line-tax">{tax}</span>}
                    </td>
                    {!narrow && <td className="rv-num">{tax}</td>}
                    <td className="rv-num rv-end">{line.debit > 0 ? figure(line.debit) : ''}</td>
                    <td className="rv-num rv-end">{line.credit > 0 ? figure(line.credit) : ''}</td>
                  </tr>
                );
              })}
              {detail === null && (
                <tr>
                  <td colSpan={narrow ? 3 : 4}><span className="rv-bone" /></td>
                </tr>
              )}
            </tbody>
          </table>
        )}
        {[...(detail?.notes ?? []).map((n) => ({ ...n, back: false })), ...(detail?.withdrawn ?? []).map((n) => ({ ...n, back: true }))].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((n) => (
          <p key={n.id} className={`rv-note${n.back ? ' rv-note--back' : ''}`}>
            <CommentGlyph size={16} />
            <span>
              {n.back ? <s>{noteWords(t, n)}</s> : noteWords(t, n)}{' '}
              <span className="rv-dim">
                {n.source === 'prepare' || seatName(n.by).label === '' ? '' : `${seatName(n.by).label}, `}
                {formatDate(bookDayOf(n.at))}
                {n.back && `, ${t('review.noteBack')}`}
              </span>
            </span>
            {!readOnly && n.source === 'manual' && n.by !== null && n.by === whoami?.actor && (
              <IconButton quiet={false} icon={n.back ? 'restore' : 'close'} small name={t(n.back ? 'review.noteRestore' : 'review.noteWithdraw')} context="" onClick={own(() => onTakeNote(n.id, !n.back))} />
            )}
          </p>
        ))}
        {!readOnly && (
          <form
            className="rv-do"
            onSubmit={(event) => {
              event.preventDefault();
              onNote(true);
            }}
          >
            <input
              ref={noteRef}
              className="field"
              value={note}
              placeholder={t('review.note')}
              aria-label={t('review.note')}
              data-rv-note={entry.entryId}
              onBlur={() => onNote(false)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || note === '') return;
                event.stopPropagation();
                onWrite('');
              }}
              onChange={(event) => onWrite(event.target.value)}
            />
            {/* Enter saves the note; a phone's keyboard has no Enter hint without a submit. */}
            <button type="submit" className="visually-hidden" tabIndex={-1}>{t('review.noteSave')}</button>
            {one?.buttons}
            {acts && entry.status === 'open' && (
              <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onKeyDown={once} onClick={own(onFlag)}>
                <FlagGlyph size={16} />
                {t('review.flag')}
              </button>
            )}
            {acts && entry.status === 'flagged' && (
              <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onKeyDown={once} onClick={own(onUnflag)}>
                <FlagGlyph size={16} />
                {t('review.unflag')}
              </button>
            )}
          </form>
        )}
        <div className="rv-ways">
          {!corrects && (
            <Link className="btn btn--ghost btn--sm rv-journal" to={entryHref(entry.entryId)}>
              <OpenGlyph size={16} />
              {t('review.inJournal')}
            </Link>
          )}
          {narrow && one === undefined && entry.number !== null && <span className="rv-dim">{t('review.numbered', { number: entry.number })}</span>}
        </div>
      </div>
      <div className="rv-open-receipt">{receipt}</div>
    </div>
  );
}
