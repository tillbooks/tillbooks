/**
 * The list of the page Prüfung (A25 §11, option C): four groups, the ones that need a look open, the calm and the
 * approved ones closed. An entry opens below its own row. The calm group is approved in two steps: the first press lays
 * its entries open, only the second approves them, and it approves the ones on the screen, by id.
 */
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';

import { ChevronDownGlyph, ChevronRightGlyph, OpenRingGlyph, StatusSuccessGlyph, UploadGlyph, VOCABULARY, WarnTriangleGlyph, ArrowAnGlyph } from '../../components/icons';
import { FileDrop } from '../../components/FileDrop';
import { HeadCell, HeaderStrip, type HeaderColumn, type HeaderFilterView } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import { useT, formatDate } from '../../i18n';
import { COMMIT_TARGET_CLASS } from '../../lib/motion';
import { namedSides, type Named } from './accountNames';
import { lacksReceipt, ratesOf, textOf, type ReviewEntry, type ReviewGroup, type ReviewSide } from './model';
import { noteWords, reasonSentence, reasonShort, reasonsInRow, reasonsOfRow } from './reasonWords';
import { useFittedColumns, useListShape } from './useFittedColumns';
import { dayOfMonth, figure } from './words';

const ApproveGlyph = VOCABULARY.approve.glyph;
const AttachGlyph = VOCABULARY.attach.glyph;
const CommentGlyph = VOCABULARY.comment.glyph;
const FlagGlyph = VOCABULARY.flag.glyph;

/** How long after the calm group was laid open its second button stays deaf: a double press is one press. */
export const ARM_DEAF_MS = 500;

const GROUP_GLYPH = { odd: WarnTriangleGlyph, flagged: FlagGlyph, calm: OpenRingGlyph, approved: StatusSuccessGlyph } as const;

export interface ReviewListProps {
  /** One plain list: no groups, and the last column says what is marked or approved. */
  flat: boolean;
  /** `once`, `number`, `always`: where an account carries its name (`accountNames.ts`). */
  names: string;
  /** `hover` or `always`: when a row shows flag and note. */
  rowActs: string;
  /** Under the heads when nothing is left: they stay, so a filter being typed keeps its field. */
  empty: ReactNode;
  /** The last line of the card, below every group. */
  foot: ReactNode;
  groups: readonly { group: ReviewGroup; rows: readonly ReviewEntry[]; open: boolean }[];
  view: HeaderFilterView<ReviewEntry>;
  columns: readonly HeaderColumn<ReviewEntry>[];
  currency: string;
  /** A phone. A list too narrow for its columns lays out the same way, whatever the window is. */
  narrow: boolean;
  /** `31.12.` in a month, the whole date in a year. */
  wholeYear: boolean;
  /** The period is locked: nothing here can be changed. */
  readOnly: boolean;
  canAttach: boolean;
  openId: string | null;
  selected: ReadonlyMap<string, string>;
  /** The calm group is laid open and waits for its second press. */
  /** The calm entries laid open by the first press, as they were seen; null at rest. */
  armed: ReadonlyMap<string, string> | null;
  busy: ReadonlySet<string>;
  sweeping: boolean;
  landed: string | null;
  onToggleGroup: (group: ReviewGroup) => void;
  onToggleRow: (entryId: string) => void;
  onSelect: (entryIds: readonly string[], on: boolean) => void;
  onArm: () => void;
  onDisarm: () => void;
  onApproveShown: () => void;
  onApprove: (entry: ReviewEntry) => void;
  onFlag: (entry: ReviewEntry) => void;
  onUnflag: (entry: ReviewEntry) => void;
  onNote: (entry: ReviewEntry) => void;
  onAttach: (entry: ReviewEntry, file: File) => void;
  renderOpen: (entry: ReviewEntry, cut: boolean, narrow: boolean, acts: boolean) => ReactNode;
}

/** Scroll the page's own scroll region, never the window around it, until the group's first entry stands under its head. */
function bringUnderHeads(head: HTMLElement): void {
  const region = head.closest('main');
  const first = head.parentElement?.nextElementSibling?.firstElementChild;
  if (region === null || first == null) return;
  region.scrollTop += head.getBoundingClientRect().top - region.getBoundingClientRect().top;
  // The head is pinned now, and what it covers comes back out from under it.
  region.scrollTop -= Math.max(0, head.getBoundingClientRect().bottom - first.getBoundingClientRect().top);
}

/** A click that belongs to the control it hit, never to the row or the head around it. */
export const own = (act: () => void) => (event: MouseEvent) => {
  event.stopPropagation();
  // The second click of a double click lands where the list has moved another entry to.
  if (event.detail > 1) return;
  act();
};
/** Holding Enter is one press, not many. */
export const once = (event: KeyboardEvent) => {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
};

export function ReviewList(props: ReviewListProps) {
  const { groups, view, columns, currency, readOnly, openId, selected, armed, onSelect } = props;
  const t = useT();
  const listRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const shape = useListShape(cardRef);
  const narrow = props.narrow || shape !== 'columns';
  const roomy = !props.narrow && shape === 'roomy';
  const named = useMemo(() => namedSides(groups.flatMap((g) => (g.open ? g.rows : [])), props.names), [groups, props.names]);
  useFittedColumns(listRef, !narrow, groups, props.names);
  const pickable = groups.flatMap((g) => (g.open && g.group !== 'approved' ? g.rows.filter((r) => r.status !== 'approved').map((r) => r.entryId) : []));
  const all = pickable.length > 0 && pickable.every((id) => selected.has(id));
  const armedAt = useRef(0);
  const goRef = useRef<HTMLButtonElement | null>(null);
  const armedHead = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (armed === null) return;
    armedAt.current = performance.now();
    if (armedHead.current !== null) bringUnderHeads(armedHead.current);
    goRef.current?.focus({ preventScroll: true });
  }, [armed]);

  return (
    <div className="rv-card" ref={cardRef}>
      {/* Two lines per entry: the heads are gone, their sort and filter open from the header's icon, here stand the filters set.
          It stays mounted at rest, so a filter emptied while typing keeps its field. */}
      {narrow && view.enabled && <HeaderStrip view={view} />}
      <div ref={listRef} className={`rv-list${narrow ? ' rv-list--narrow' : ''}${roomy ? ' rv-list--roomy' : ''}`} role="table" aria-label={t('review.title')} data-acts={props.rowActs} data-flat={props.flat ? '' : undefined} data-vat={columns.some((c) => c.key === 'vat') ? 'show' : undefined} data-reason={columns[0]?.key === 'reason' ? 'front' : undefined}>
        {!narrow && (
          <div role="rowgroup" className="rv-sub">
            <div role="row" className="rv-row rv-head hf-head">
              <span role="columnheader" className="rv-tick">
                {!readOnly && pickable.length > 0 && (
                  <input type="checkbox" checked={all} aria-label={t('review.selectAll')} onChange={() => onSelect(pickable, !all)} />
                )}
              </span>
              {columns.map((c) => (
                <span key={c.key} role="columnheader" className={c.align === 'end' ? 'rv-end' : undefined}>
                  {view.enabled ? <HeadCell view={view} column={c} /> : c.label}
                </span>
              ))}
              <span role="columnheader" className="rv-acts">
                {view.activeCount > 0 ? (
                  <IconButton icon="close" small name={t('review.clearFilter')} context="" onClick={view.clearAll} />
                ) : (
                  <span className="visually-hidden">{t('review.col.actions')}</span>
                )}
              </span>
            </div>
          </div>
        )}
        {groups.map(({ group, rows, open }) => {
          const Glyph = GROUP_GLYPH[group];
          const sum = rows.reduce((s, r) => s + r.totalMinor, 0);
          const calm = group === 'calm' && !readOnly;
          const ready = calm && armed !== null && open;
          return (
            <Fragment key={group}>
              {!props.flat && <div role="rowgroup" className="rv-sub">
                <div ref={ready ? armedHead : undefined} role="row" className={`rv-group rv-group--${group}${ready ? ' rv-group--armed' : ''}`} onClick={() => props.onToggleGroup(group)}>
                  <span role="cell" className={`rv-group-name${narrow && calm ? ' rv-group-name--two' : ''}`}>
                    <button type="button" className="rv-group-button" aria-expanded={open} onClick={own(() => props.onToggleGroup(group))}>
                      <Glyph size={16} />
                      <span className="rv-group-word">{t(`review.group.${group}`)}</span>
                      <span className="rv-num rv-dim">{rows.length}</span>
                    </button>
                    <span className="rv-num rv-group-sum">{narrow ? figure(sum) : `${currency} ${figure(sum)}`}</span>
                  </span>
                  <span role="cell" className="rv-group-acts">
                    {ready ? (
                      <>
                        <IconButton icon="close" small name={t('review.cancel')} context="" onClick={own(props.onDisarm)} />
                        <button
                          ref={goRef}
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={props.sweeping}
                          onKeyDown={once}
                          onClick={own(() => {
                            if (performance.now() - armedAt.current >= ARM_DEAF_MS) props.onApproveShown();
                          })}
                        >
                          <ApproveGlyph size={16} />
                          {t(narrow ? 'review.approveCount' : 'review.approveEntries', { count: rows.filter((r) => armed.has(r.entryId)).length })}
                        </button>
                      </>
                    ) : (
                      calm && (
                        <button type="button" className="btn btn--secondary btn--sm" disabled={props.sweeping} onKeyDown={once} onClick={own(props.onArm)}>
                          <ApproveGlyph size={16} />
                          {t('review.approveCount', { count: rows.length })}
                        </button>
                      )
                    )}
                    {open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
                  </span>
                </div>
              </div>}
              {open && (
                <div role="rowgroup" className="rv-sub">
                  {rows.map((entry) => (
                    <Row key={entry.entryId} entry={entry} open={openId === entry.entryId} {...props} narrow={narrow} roomy={roomy} named={named.get(entry.entryId)} />
                  ))}
                </div>
              )}
            </Fragment>
          );
        })}
      </div>
      {groups.length === 0 && props.empty}
      {props.foot}
    </div>
  );
}

/** An account: its number, and its name where it first stands; elsewhere the name is there on hover and for a screen reader. */
function Side({ side, named }: { side: ReviewSide | null; named: boolean }) {
  const t = useT();
  if (side === null) return null;
  const words = `${side.number} ${side.name}`.trim();
  return (
    <span className="rv-side" title={words}>
      {named ? (
        <span className="rv-cut">{words}</span>
      ) : (
        <span className="rv-num">
          {side.number}
          <span className="visually-hidden"> {side.name}</span>
        </span>
      )}
      {side.more > 0 && (
        <span className="rv-dim">
          <span aria-hidden="true">+{side.more}</span>
          <span className="visually-hidden">{t('review.moreAccounts', { count: side.more })}</span>
        </span>
      )}
    </span>
  );
}

/** What the last column says at rest: compared to what an entry is odd, or what somebody wrote on a marked one. */
function Why({ entry, narrow, phone, flat }: { entry: ReviewEntry; narrow: boolean; phone: boolean; flat: boolean }) {
  const t = useT();
  if (flat && entry.status !== 'open') {
    // No group names it here: the mark stands with what was written on it.
    const [Glyph, words] = entry.status === 'approved' ? [ApproveGlyph, t('review.group.approved')] : [FlagGlyph, entry.note === null ? t('review.group.flagged') : noteWords(t, entry.note)];
    return (
      <span className="rv-why-word rv-why-word--note" title={entry.status === 'flagged' ? `${t('review.group.flagged')}: ${words}` : undefined}>
        <Glyph size={16} />
        {entry.status === 'flagged' && entry.note !== null && <span className="visually-hidden">{t('review.group.flagged')}: </span>}
        <span className="rv-cut">{words}</span>
      </span>
    );
  }
  // A missing receipt no check looks for is still said where no button says it.
  if (flat && entry.reasons.length === 0) {
    return narrow && lacksReceipt(entry) ? (
      <span className="rv-why-word">
        <WarnTriangleGlyph size={16} />
        <span className="rv-cut">{t('review.receipt.missing')}</span>
      </span>
    ) : null;
  }
  if (entry.status === 'flagged') {
    if (entry.note === null) return null;
    const words = noteWords(t, entry.note);
    return (
      <span className="rv-why-word rv-why-word--note" title={words}>
        <CommentGlyph size={16} />
        <span className="rv-cut">{words}</span>
      </span>
    );
  }
  const reasons = entry.status === 'open' ? reasonsOfRow(entry.reasons, narrow) : [];
  const most = reasonsInRow(phone);
  if (reasons.length === 0) return null;
  const words = reasons.slice(0, most).map((r) => reasonShort(t, r, entry));
  return (
    <span className="rv-why-word" title={reasons.map((r) => reasonSentence(t, r, entry)).join('\n')}>
      <WarnTriangleGlyph size={16} />
      <span className="rv-cut">{words.map((w, i) => (i === 0 ? w : w.charAt(0).toLocaleLowerCase('de-CH') + w.slice(1))).join(', ')}</span>
      {reasons.length > most && <span className="rv-more-count">{`+${reasons.length - most}`}</span>}
    </span>
  );
}

/** `roomy`: two lines per entry in a wide window, where all three acts still fit. */
function Row(props: ReviewListProps & { entry: ReviewEntry; open: boolean; roomy: boolean; named: Named | undefined }) {
  const { entry, open, narrow, roomy, readOnly, selected, busy, wholeYear } = props;
  const t = useT();
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (open && el !== null) setCut(el.scrollWidth > el.clientWidth);
  }, [open, props.groups]);
  const vat = props.columns.some((c) => c.key === 'vat');
  const reasonFront = props.columns[0]?.key === 'reason';
  const why = <span role="cell"><Why entry={entry} narrow={false} phone={false} flat={props.flat} /></span>;
  const working = busy.has(entry.entryId) || props.sweeping;
  const settled = entry.status === 'approved';
  const day = wholeYear ? formatDate(entry.date) : dayOfMonth(entry.date);
  const text = textOf(entry, t('review.reversal')) ?? t('review.noText');
  const toggle = () => props.onToggleRow(entry.entryId);
  const tick = (
    <span role="cell" className="rv-tick" onClick={(event) => event.stopPropagation()}>
      {!readOnly && !settled && (
        <input type="checkbox" checked={selected.has(entry.entryId)} aria-label={t('review.select', { text })} onChange={(event) => props.onSelect([entry.entryId], event.target.checked)} />
      )}
    </span>
  );
  const opener = (
    <button type="button" className="rv-opener rv-cut" aria-expanded={open} title={text} onClick={(event) => { event.stopPropagation(); toggle(); }}>
      <span ref={textRef} className="rv-cut rv-text">{text}</span>
    </button>
  );
  const approve = !readOnly && !settled && (
    <IconButton icon="approve" small name={t('review.approve')} context="" disabled={working} onKeyDown={once} onClick={own(() => props.onApprove(entry))} />
  );
  const more = (
    <span className="rv-more">
      {!readOnly && !settled && (
        <IconButton
          icon="flag"
          small
          name={t(entry.status === 'flagged' ? 'review.unflag' : 'review.flag')}
          context=""
          className={entry.status === 'flagged' ? 'rv-flag--on' : undefined}
          disabled={working}
          onKeyDown={once}
          onClick={own(() => (entry.status === 'flagged' ? props.onUnflag(entry) : props.onFlag(entry)))}
        />
      )}
      {!readOnly && <IconButton icon="comment" small name={t('review.note')} context="" onClick={own(() => props.onNote(entry))} />}
    </span>
  );
  const className = ['rv-row rv-entry', open ? 'rv-entry--open' : '', props.landed === entry.entryId ? COMMIT_TARGET_CLASS : ''].filter(Boolean).join(' ');

  return (
    <>
      {narrow ? (
        <div role="row" className={className} data-rv-entry={entry.entryId} onClick={toggle}>
          {tick}
          <span role="cell" className="rv-two">
            <span className="rv-line">
              {opener}
              <span className="rv-num">{figure(entry.totalMinor)}</span>
            </span>
            <span className="rv-line rv-second">
              <span className="rv-num">{day}</span>
              <span className="rv-num" title={entry.debit === null ? undefined : `${entry.debit.number} ${entry.debit.name}`}>{entry.debit?.number}{roomy && (entry.debit?.more ?? 0) > 0 && ` +${entry.debit?.more ?? 0}`}</span>
              <ArrowAnGlyph size={16} />
              <span className="rv-num" title={entry.credit === null ? undefined : `${entry.credit.number} ${entry.credit.name}`}>{entry.credit?.number}{roomy && (entry.credit?.more ?? 0) > 0 && ` +${entry.credit?.more ?? 0}`}</span>
              {entry.receipt.count > 0 && (
                <span title={t('review.receipt.there')}>
                  <AttachGlyph size={16} />
                  <span className="visually-hidden">{t('review.receipt.there')}</span>
                </span>
              )}
              <span className="rv-line-end rv-num">{entry.status === 'flagged' || (entry.status === 'open' && entry.reasons.length > 0) || (props.flat && (settled || lacksReceipt(entry))) ? <Why entry={entry} narrow phone={!roomy} flat={props.flat} /> : vat && ratesOf(entry)}</span>
            </span>
          </span>
          <span role="cell" className="rv-acts">{roomy && more}{approve}</span>
        </div>
      ) : (
        <div role="row" className={className} data-rv-entry={entry.entryId} onClick={toggle}>
          {tick}
          {reasonFront && why}
          <span role="cell" className="rv-num">{day}</span>
          <span role="cell" className="rv-num rv-end">{entry.number}</span>
          <span role="cell" className="rv-min">{opener}</span>
          <span role="cell" className="rv-min"><Side side={entry.debit} named={props.named?.debit === true} /></span>
          <span role="cell" className="rv-min"><Side side={entry.credit} named={props.named?.credit === true} /></span>
          {vat && <span role="cell" className="rv-num rv-end">{ratesOf(entry)}</span>}
          <span role="cell" className="rv-num rv-end">{figure(entry.totalMinor)}</span>
          <span role="cell" onClick={(event) => { if (event.target instanceof Element && event.target.closest('.file-drop') !== null) event.stopPropagation(); }}>
            {entry.receipt.count > 0 ? (
              <button type="button" className="rv-clip" aria-label={t('review.receipt.show', { count: entry.receipt.count })} onClick={(event) => { event.stopPropagation(); toggle(); }}>
                <AttachGlyph size={16} />
                {entry.receipt.count > 1 && entry.receipt.count}
              </button>
            ) : (
              entry.receipt.needed &&
              (props.canAttach && !readOnly ? (
                <span className={`rv-attach${settled ? '' : ' rv-attach--waits'}`} title={t('review.receipt.attach')}>
                  <UploadGlyph size={16} />
                  <FileDrop
                    variant="button"
                    label={t('review.receipt.missing')}
                    onFiles={(files) => {
                      const first = files[0];
                      if (first !== undefined) props.onAttach(entry, first);
                    }}
                  />
                </span>
              ) : (
                <span className="rv-why-word"><UploadGlyph size={16} />{t('review.receipt.missing')}</span>
              ))
            )}
          </span>
          {!reasonFront && why}
          <span role="cell" className="rv-acts">
            {more}
            {approve}
          </span>
        </div>
      )}
      {open && (
        <div role="row" className="rv-open-row">
          <div role="cell" className="rv-open-cell">{props.renderOpen(entry, cut, narrow, narrow && !roomy)}</div>
        </div>
      )}
    </>
  );
}
