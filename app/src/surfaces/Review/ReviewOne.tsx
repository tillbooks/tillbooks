/**
 * One after the other (A25 §11, `review.view` = `one_by_one`): what is still to do on the left, one entry large beside its
 * receipt. Enter approves and goes on, M marks, the arrows step. A box too narrow for both shows the entry alone; its
 * place in the queue opens the queue.
 */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';

import { COMMIT_TARGET_CLASS } from '../../lib/motion';
import { takesTyping } from '../../lib/typing';
import { HeadCell, HeaderStrip, type HeaderColumn, type HeaderFilterView } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import { ChevronDownGlyph, VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { formatDate, useT } from '../../i18n';
import { lacksReceipt, textOf, type ReviewEntry } from './model';
import { Pop } from './Pop';
import { reasonSentence } from './reasonWords';
import { ARM_DEAF_MS, once, own } from './ReviewList';
import { useListShape } from './useFittedColumns';
import { dayOfMonth, figure } from './words';

const ApproveGlyph = VOCABULARY.approve.glyph;
const FlagGlyph = VOCABULARY.flag.glyph;

/** The heads the queue shows; the other columns' filters stand above it while they are set. */
const HEADS = ['date', 'text', 'amount'];
/** What lies over the page: a dialog, or whatever something has opened (help, gear, month, filter, place, a menu's card).
 *  The search is a field in the page, over nothing. */
const OVER = '[aria-modal="true"], .rv [aria-expanded="true"]:not([data-icon="search"]), [aria-haspopup][aria-expanded="true"]';
/** «g m» is the menu's own chord (`app/keyboard.tsx`): an M right after a G marks nothing. */
const CHORD_MS = 1200;
/** The keys that press something: an act here, a button or an item elsewhere. */
const PRESSES = ['enter', ' ', 'm'];

export interface OneParts {
  /** Above the lines: what the entry is, its amount, its place in the queue. */
  head: ReactNode;
  /** Beside the note: mark and approve. */
  buttons: ReactNode;
}

export function ReviewOne({ queue, current, ready, empty, view, columns, currency, wholeYear, readOnly, working, landed, onGo, onApprove, onFlag, onUnflag, renderOpen }: {
  queue: readonly ReviewEntry[];
  current: ReviewEntry | null;
  /** The lines of the entry are on the screen: no key acts on what nobody has seen. */
  ready: boolean;
  empty: ReactNode;
  view: HeaderFilterView<ReviewEntry>;
  columns: readonly HeaderColumn<ReviewEntry>[];
  currency: string;
  wholeYear: boolean;
  readOnly: boolean;
  /** An act on the entry shown is under way. */
  working: boolean;
  landed: string | null;
  onGo: (entryId: string) => void;
  onApprove: (entry: ReviewEntry) => void;
  onFlag: (entry: ReviewEntry) => void;
  onUnflag: (entry: ReviewEntry) => void;
  renderOpen: (entry: ReviewEntry, narrow: boolean, parts: OneParts) => ReactNode;
}) {
  const t = useT();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const queueRef = useRef<HTMLDivElement | null>(null);
  const tight = useListShape(cardRef) === 'tight';
  const at = current === null ? -1 : queue.findIndex((e) => e.entryId === current.entryId);
  const currentId = current?.entryId ?? null;
  const words = (e: ReviewEntry) => textOf(e, t('review.reversal')) ?? t('review.noText');
  /** What waits for a look: the sign alone in the queue, its words on hover; they stand with the entry. */
  const odd = (e: ReviewEntry) => (e.status === 'approved' ? '' : e.reasons.length > 0 ? e.reasons.map((r) => reasonSentence(t, r, e)).join('\n') : lacksReceipt(e) ? t('review.receipt.missing') : '');
  const day = (e: ReviewEntry) => (wholeYear ? formatDate(e.date) : dayOfMonth(e.date));

  const openerOf = (id: string) => queueRef.current?.querySelector<HTMLElement>(`[data-rv-entry="${CSS.escape(id)}"] .rv-opener`) ?? null;
  // The keys work at once: the focus starts in the queue, unless the person has it somewhere.
  useEffect(() => {
    if (document.activeElement === document.body || document.activeElement === null) (currentId === null ? null : (openerOf(currentId) ?? cardRef.current))?.focus({ preventScroll: true });
  }, []);
  // The entry shown stays in sight in its queue, which scrolls by itself, never the page.
  useLayoutEffect(() => {
    const box = queueRef.current;
    const row = currentId === null ? null : openerOf(currentId)?.closest<HTMLElement>('[data-rv-entry]');
    if (box === null || row == null) return;
    // A focus on a row is on the entry shown, whatever showed it: Enter then means that one. Anywhere else it stays.
    if (document.activeElement?.closest('.rv-queue .rv-opener') != null) openerOf(currentId as string)?.focus({ preventScroll: true });
    const [b, r] = [box.getBoundingClientRect(), row.getBoundingClientRect()];
    const head = box.querySelector('.rv-head')?.getBoundingClientRect().height ?? 0;
    if (r.top < b.top + head) box.scrollTop -= b.top + head - r.top;
    else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
  }, [currentId, at, tight]);

  const step = (by: number) => {
    const next = queue[at + by];
    if (next === undefined) return;
    onGo(next.entryId);
  };
  /* An act is for the entry on the screen as it stands: its lines are there, no act on it runs, and that for a moment.
     And it is a press of its own: the second press of a hasty double, wherever the first one went (a button, a card that
     closed under it, the entry before), is part of the first and no act. */
  const readyAt = useRef(Infinity);
  /** Where the last press or focus went: to the page, or to the menu beside it. */
  const onPage = useRef(true);
  const pageHas = (at: EventTarget | null) => at instanceof Element && at.closest('.rv, main') !== null;
  useLayoutEffect(() => {
    readyAt.current = ready && !working ? performance.now() : Infinity;
  }, [currentId, ready, working]);
  /** The press now under way and the one before it, anywhere on the screen. */
  const presses = useRef<readonly [before: number, now: number]>([-Infinity, -Infinity]);
  const looked = (act: () => void) => {
    const now = performance.now();
    if (now - readyAt.current >= ARM_DEAF_MS && now - presses.current[0] >= ARM_DEAF_MS) act();
  };
  const chord = useRef(0);
  const onKey = (event: KeyboardEvent) => {
    const el = event.target as HTMLElement;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    // The keys belong to the page while the person was last on it, also beside a control and from the head of the page
    // (Enter there is the control's own), and while nothing lies over it.
    if (!onPage.current || (el !== document.body && !pageHas(el)) || document.querySelector(OVER) !== null) return;
    if (takesTyping(el) || el.closest('[role="separator"]') !== null) return;
    const key = event.key.toLowerCase();
    const after = event.timeStamp - chord.current < CHORD_MS && chord.current !== 0;
    chord.current = key === 'g' && !after ? event.timeStamp : 0;
    if (key === 'arrowdown' || key === 'arrowright' || key === 'arrowup' || key === 'arrowleft') {
      event.preventDefault();
      step(key === 'arrowdown' || key === 'arrowright' ? 1 : -1);
      return;
    }
    if (current === null || readOnly || current.status === 'approved' || event.repeat) return;
    if (key === 'enter') {
      // On any other control Enter is that control's own.
      const control = el.closest('button, a');
      if (control !== null && control !== openerOf(current.entryId)) return;
      event.preventDefault();
      looked(() => onApprove(current));
    } else if (key === 'm' && !after) {
      event.preventDefault();
      if (current.status === 'open') looked(() => onFlag(current));
    }
  };

  const onKeyRef = useRef(onKey);
  onKeyRef.current = onKey;
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onKeyRef.current(event);
    const went = (event: Event) => {
      // A card hangs outside the app: what is pressed in it changes nothing, it was opened from the page or the menu.
      const app = cardRef.current?.closest('body > *');
      if (pageHas(event.target)) onPage.current = true;
      else if (app?.contains(event.target as Node) === true) onPage.current = false;
    };
    const pressed = (event: Event) => {
      if (event instanceof KeyboardEvent && (event.repeat || !PRESSES.includes(event.key.toLowerCase()))) return;
      presses.current = [presses.current[1], performance.now()];
    };
    window.addEventListener('keydown', pressed, true);
    window.addEventListener('pointerdown', pressed, true);
    document.addEventListener('keydown', listen);
    document.addEventListener('pointerdown', went, true);
    document.addEventListener('focusin', went);
    return () => {
      window.removeEventListener('keydown', pressed, true);
      window.removeEventListener('pointerdown', pressed, true);
      document.removeEventListener('keydown', listen);
      document.removeEventListener('pointerdown', went, true);
      document.removeEventListener('focusin', went);
    };
  }, []);

  const heads = columns.filter((c) => HEADS.includes(c.key));
  const elsewhere = tight || columns.some((c) => !HEADS.includes(c.key) && view.filterOf(c.key) !== '');
  const place = `${at + 1} ${t('review.one.of', { count: queue.length })}`;

  const acts = current !== null && !readOnly && current.status !== 'approved' && (
    <>
      <button type="button" className="btn btn--secondary btn--sm" disabled={working} aria-disabled={!ready} onKeyDown={once} onClick={own(() => looked(() => (current.status === 'flagged' ? onUnflag(current) : onFlag(current))))}>
        <FlagGlyph size={16} />
        {t(current.status === 'flagged' ? 'review.unflag' : 'review.flag')}
        {current.status === 'open' && <kbd className="rv-key" aria-hidden="true">M</kbd>}
      </button>
      <button type="button" className="btn btn--secondary btn--sm" disabled={working} aria-disabled={!ready} onKeyDown={once} onClick={own(() => looked(() => onApprove(current)))}>
        <ApproveGlyph size={16} />
        {t('review.approve')}
        <kbd className="rv-key" aria-hidden="true">Enter</kbd>
      </button>
    </>
  );

  return (
    <div className={`rv-card rv-one${tight ? ' rv-one--tight' : ''}`} ref={cardRef} tabIndex={-1}>
      {elsewhere && view.enabled && <HeaderStrip view={view} />}
      {current === null ? (
        empty
      ) : (
        <div className="rv-one-in">
          {!tight && (
            <div ref={queueRef} className="rv-queue" role="table" aria-label={t('review.one.queue')}>
              <div role="rowgroup" className="rv-sub">
                <div role="row" className="rv-row rv-head hf-head">
                  {heads.map((c) => (
                    <span key={c.key} role="columnheader" className={c.align === 'end' ? 'rv-end' : undefined}>
                      {view.enabled ? <HeadCell view={view} column={c} /> : c.label}
                    </span>
                  ))}
                </div>
              </div>
              <div role="rowgroup" className="rv-sub">
                {queue.map((e) => {
                  const on = e.entryId === current.entryId;
                  return (
                    <div key={e.entryId} role="row" data-rv-entry={e.entryId} className={['rv-row rv-entry', on ? 'rv-entry--on' : '', landed === e.entryId ? COMMIT_TARGET_CLASS : ''].filter(Boolean).join(' ')} onClick={() => onGo(e.entryId)}>
                      <span role="cell" className="rv-num">{day(e)}</span>
                      <span role="cell" className="rv-min">
                        <button type="button" className="rv-opener rv-cut" title={words(e)} aria-current={on ? 'true' : undefined} tabIndex={on ? 0 : -1}>
                          <span className="rv-cut rv-text">{words(e)}</span>
                        </button>
                      </span>
                      <span role="cell" className="rv-queue-end">
                        {e.status === 'flagged' && (
                          <span className="rv-queue-mark" title={t('review.group.flagged')}>
                            <FlagGlyph size={16} />
                            <span className="visually-hidden">{t('review.group.flagged')}</span>
                          </span>
                        )}
                        {odd(e) !== '' && (
                          <span className="rv-why-word" title={odd(e)}>
                            <WarnTriangleGlyph size={16} />
                            <span className="visually-hidden">{odd(e)}</span>
                          </span>
                        )}
                        <span className="rv-num">{figure(e.totalMinor)}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <div className="rv-one-entry">
            {renderOpen(current, tight, {
              head: (
                <div className="rv-one-head">
                  <h2>{words(current)}</h2>
                  <p className="rv-one-meta">
                    <span className="rv-num">{day(current)}</span>
                    {current.number !== null && <span className="rv-num">{t('review.numbered', { number: current.number })}</span>}
                    {current.status !== 'open' && (
                      <span className="rv-one-state">
                        {current.status === 'flagged' ? <FlagGlyph size={16} /> : <ApproveGlyph size={16} />}
                        {t(`review.group.${current.status}`)}
                      </span>
                    )}
                  </p>
                  <p className="rv-one-amount rv-num">
                    <span>{currency}</span> {figure(current.totalMinor)}
                  </p>
                  <span className="rv-one-step">
                    <IconButton icon="previous" small name={t('review.one.previous')} context="" disabled={at <= 0} onClick={() => step(-1)} />
                    {tight ? (
                      <Pop
                        label={t('review.one.queue')}
                        className="rv-one-pop"
                        trigger={(props) => (
                          <button type="button" className="btn btn--ghost btn--sm rv-num" {...props}>
                            {place}
                            <ChevronDownGlyph size={16} />
                          </button>
                        )}
                      >
                        {(close) =>
                          queue.map((e) => (
                            <button
                              key={e.entryId}
                              type="button"
                              className="rv-pop-item"
                              aria-current={e.entryId === current.entryId ? 'true' : undefined}
                              onClick={() => {
                                close();
                                onGo(e.entryId);
                              }}
                            >
                              <span className="rv-num rv-dim">{day(e)}</span>
                              <span className="rv-cut">{words(e)}</span>
                              <span className="rv-num rv-pop-sum">{figure(e.totalMinor)}</span>
                            </button>
                          ))
                        }
                      </Pop>
                    ) : (
                      <span className="rv-num">{place}</span>
                    )}
                    <IconButton icon="next" small name={t('review.one.next')} context="" disabled={at >= queue.length - 1} onClick={() => step(1)} />
                  </span>
                </div>
              ),
              buttons: tight ? null : acts,
            })}
          </div>
          {tight && acts !== false && <div className="rv-one-bar">{acts}</div>}
        </div>
      )}
    </div>
  );
}
