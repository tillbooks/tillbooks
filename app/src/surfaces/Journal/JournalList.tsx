/**
 * The list of the Journal, drawn from the lines `listModel.ts` decided: one grid on one card, so Soll, Haben, Beleg and
 * Betrag stand in one line from the first row to the last. The heads are the shared ones (D262). On a phone a booking
 * takes two lines and the heads fold into the header's sort icon.
 */
import { Fragment, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';

import { HeadCell, type HeaderFilterView } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import { Tooltip } from '../../components/Tooltip';
import { ArrowAnGlyph, ChevronDownGlyph, ChevronRightGlyph, VOCABULARY } from '../../components/icons';
import { useI18n } from '../../i18n';
import { COLUMN_KEY_STEP, MAX_COLUMN_PX, MIN_COLUMN_PX, clampColumnWidth, type ColumnWidthsApi } from '../../lib/columnWidths';
import { COMMIT_TARGET_CLASS } from '../../lib/motion';
import { AccountWords } from './EntryInline';
import { ReversalGlyph } from './glyphs';
import { DRAFTS_KEY, type JournalLine, type NameShown } from './listModel';
import { listedBaseTotal } from './money';
import { dayTitle, entryWords, figure, kindWords, shortDay, shortSpan } from './words';
import type { JournalEntry, JournalFold, JournalSideAccount } from './types';

const AttachGlyph = VOCABULARY.attach.glyph;
const CommentGlyph = VOCABULARY.comment.glyph;
const EditGlyph = VOCABULARY.edit.glyph;

export type ColumnKey = 'date' | 'number' | 'text' | 'debit' | 'credit' | 'receipt' | 'amount';
/** The heads' columns plus the arrow between the two accounts and the chevron at the end. */
type Track = ColumnKey | 'arrow' | 'act';
const TRACK: Record<Track, string> = {
  date: 'max-content', number: 'max-content', text: 'minmax(11rem, max-content)', debit: 'minmax(3.25rem, max-content)', arrow: '16px',
  credit: 'minmax(3.25rem, max-content)', receipt: 'max-content', amount: 'max-content', act: 'minmax(16px, 1fr)',
};
type Gives = readonly (readonly [readonly Track[], number])[];
/** When the window is too narrow the accounts give way first, then the text, each to a width that still reads. */
const GIVES: Gives = [[['debit', 'credit'], 130], [['text'], 240]];
/** Narrower than that a cut name says nothing: the accounts are their numbers (the name on hover), and the text has the room. */
const GIVES_NUMBERS: Gives = [[['text'], 112]];
/** Beside the panel there may be no room for them either: the panel says the accounts and the receipt. */
const GIVES_SHORT: Gives = [[['text'], 104]];
const SIDES: readonly Track[] = ['debit', 'arrow', 'credit'];
type Room = 'names' | 'numbers' | 'short';
/** What each room leaves out; the stylesheet hides the same cells. */
const LEFT_OUT: Record<Room, readonly Track[]> = { names: [], numbers: ['arrow'], short: [...SIDES, 'receipt'] };
const GAP = 16;
const GAP_NUMBERS = 12;

export interface JournalListProps {
  lines: readonly JournalLine[];
  view: HeaderFilterView<JournalEntry>;
  columns: readonly ColumnKey[];
  widths: ColumnWidthsApi;
  phone: boolean;
  /** What the amounts are in: the head says it, and on the phone, which has no heads, the first line. */
  currency: string;
  /** The year a short date leaves out. */
  year: string;
  /** The period spans more than one year: a day says its own. */
  years: boolean;
  /** Entries stand under their day: a draft stands under «Entwürfe» and needs no mark of its own. */
  byDay: boolean;
  openId: string | null;
  /** The booking below its row; the caller draws it. Null while it stands in the panel. */
  opened: ReactNode;
  writtenId: string | null;
  filtered: boolean;
  /** What stands in place of rows. */
  empty: ReactNode;
  onOpen: (entry: JournalEntry) => void;
  onToggleGroup: (key: string) => void;
  onToggleFold: (key: string) => void;
  onMore: (fold: string | null) => void;
  onAttach: ((entry: JournalEntry) => void) | null;
  /** This seat sees a receipt below the opened row, so the row need not say it. */
  canSeeFiles: boolean;
  onClearFilters: () => void;
}

/** A press on the row that is not one of its own controls and not the end of selecting text. */
function onRow(act: () => void): { onClick: (event: MouseEvent) => void } {
  return {
    onClick: (event) => {
      if ((event.target as Element).closest('button, a, input') !== null) return;
      const chosen = window.getSelection?.();
      if (chosen !== null && chosen !== undefined && !chosen.isCollapsed && chosen.toString() !== '') return;
      act();
    },
  };
}

export function JournalList(props: JournalListProps) {
  const { lines, view, columns, widths, phone, empty, filtered } = props;
  const { t } = useI18n();
  const grid = useRef<HTMLDivElement | null>(null);
  const tracks: Track[] = [];
  for (const c of columns) {
    tracks.push(c);
    if (c === 'debit') tracks.push('arrow');
  }
  tracks.push('act');
  // An empty list keeps its heads while a filter is set, and they follow the window like any other.
  const space = useTracks(grid, tracks, widths.widths, filtered, phone || (lines.length === 0 && !filtered), lines);

  if (phone) {
    return (
      <div className="jl-card jl-card--phone" data-currency={props.currency} role="list" aria-label={t('journal.title')}>
        {sectionsOf(lines).map((section, i) => (
          <div key={section.group?.key ?? 'flat'} className="jl-phone-section" role="presentation">
            {section.group !== null ? <GroupLine line={section.group} years={props.years} onToggle={props.onToggleGroup} phone unit={i === 0 ? props.currency : undefined} />
              : i === 0 && <Across phone><p className="jl-unit jl-dim">{props.currency}</p></Across>}
            {section.lines.map((line) => (
              <PhoneLine key={keyOf(line)} line={line} {...props} />
            ))}
          </div>
        ))}
        {empty}
      </div>
    );
  }
  // The heads stay over a filtered list that is empty: the filter that emptied it is in them.
  const heads = view.enabled ? view.columns : view.columns.map((c) => ({ ...c, filterable: false, sortable: false }));
  return (
    <div className="jl-card">
      <div ref={grid} className="jl-grid" role="table" aria-label={t('journal.title')} style={{ gridTemplateColumns: tracks.map((k) => TRACK[k]).join(' ') }}>
        {(lines.length > 0 || filtered) && (
          <div className="jl-head hf-head" role="row">
            {tracks.map((k) => {
              if (k === 'arrow') return <span key={k} role="presentation" className="jl-c--arrow" />;
              if (k === 'act') {
                return (
                  <span key={k} role="presentation" className="jl-c jl-c--act">
                    {view.activeCount > 0 && <IconButton icon="close" small name={t('journal.clearFilters')} context="" onClick={props.onClearFilters} />}
                  </span>
                );
              }
              const column = heads.find((c) => c.key === k);
              return column === undefined ? null : (
                <span key={k} role="columnheader" className={`jl-h jl-c--${k}`}>
                  <HeadCell view={view} column={column} />
                  {widths.enabled && <WidthHandle column={k} label={column.label} widths={widths} />}
                </span>
              );
            })}
          </div>
        )}
        {sectionsOf(lines).map((section) =>
          section.group === null ? (
            <Fragment key="flat">{section.lines.map((line) => <GridLine key={keyOf(line)} line={line} tracks={tracks} space={space} {...props} />)}</Fragment>
          ) : (
            <div key={section.group.key} className="jl-section" role="rowgroup">
              <GroupLine line={section.group} years={props.years} onToggle={props.onToggleGroup} />
              {section.lines.map((line) => (
                <GridLine key={keyOf(line)} line={line} tracks={tracks} space={space} {...props} />
              ))}
            </div>
          ),
        )}
      </div>
      {empty}
    </div>
  );
}

type GroupOf = Extract<JournalLine, { t: 'group' }>;

function keyOf(line: JournalLine): string {
  switch (line.t) {
    case 'group':
      return `g:${line.key}`;
    case 'entry':
      return `e:${line.entry.id}`;
    case 'fold':
      return `f:${line.fold.key}`;
    default:
      return `m:${line.fold ?? ''}`;
  }
}

/** Each day with its entries: the day's head sticks only as long as its own entries are in view. */
function sectionsOf(lines: readonly JournalLine[]): { group: GroupOf | null; lines: JournalLine[] }[] {
  const out: { group: GroupOf | null; lines: JournalLine[] }[] = [];
  for (const line of lines) {
    if (line.t === 'group') out.push({ group: line, lines: [] });
    else {
      if (out.length === 0) out.push({ group: null, lines: [] });
      out.at(-1)?.lines.push(line);
    }
  }
  return out;
}

/** A line across every column, as the table (or the phone's list) may hold it. The wrappers draw nothing. */
function Across({ phone, children }: { phone: boolean; children: ReactNode }) {
  return phone ? <div role="listitem" className="jl-across">{children}</div> : <div role="row" className="jl-across"><div role="cell" className="jl-across">{children}</div></div>;
}

function GroupLine({ line, years, onToggle, phone = false, unit }: { line: GroupOf; years: boolean; onToggle: (key: string) => void; phone?: boolean; unit?: string | undefined }) {
  const { t, locale } = useI18n();
  return (
    <Across phone={phone}>
      <button type="button" className={`jl-group${line.key === DRAFTS_KEY ? '' : ' jl-group--day'}`} aria-expanded={line.open} onClick={() => onToggle(line.key)}>
        {line.open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
        <span>{line.date === null ? t('journal.drafts') : dayTitle(line.date, locale, years)}</span>
        <span className="jl-dim t-num">{line.count}</span>
        {unit !== undefined && <span className="jl-unit jl-dim">{unit}</span>}
      </button>
    </Across>
  );
}

function rowClass(line: Extract<JournalLine, { t: 'entry' }>, props: JournalListProps): string {
  const { entry } = line;
  return ['jl-row', entry.id === props.openId ? 'jl-row--open' : '', line.inFold ? 'jl-row--in' : '', entry.id === props.writtenId ? COMMIT_TARGET_CLASS : ''].filter(Boolean).join(' ');
}

function GridLine({ line, tracks, space, ...props }: JournalListProps & { line: JournalLine; tracks: readonly Track[]; space: Room }) {
  const { t } = useI18n();
  if (line.t === 'group') return null;
  if (line.t === 'more') return <Across phone={props.phone}><More line={line} onMore={props.onMore} /></Across>;
  if (line.t === 'fold') {
    const { fold } = line;
    const toggle = (): void => props.onToggleFold(fold.key);
    return (
      <div className={`jl-row jl-row--fold${line.open ? ' jl-row--in' : ''}`} role="row" {...onRow(toggle)}>
        {tracks.map((k) => (
          <span key={k} role="cell" className={`jl-c jl-c--${k}`}>
            {k === 'date' ? <DateWords text={shortSpan(fold.from, fold.to, props.year, (from, to) => t('journal.period.range', { from, to }))} shown={line.showDate} />
              : k === 'text' ? <FoldWords fold={fold} open={line.open} onToggle={toggle} />
              : k === 'debit' ? <Side account={fold.debitAccount} named={line.names.debit} />
              : k === 'arrow' ? <Arrow />
              : k === 'credit' ? <Side account={fold.creditAccount} named={line.names.credit} />
              : k === 'receipt' ? <FoldReceipts fold={fold} />
              : k === 'amount' ? <Tooltip content={t('journal.sumOf', { count: fold.count })}><span className="t-num">{figure(fold.sum)}</span></Tooltip>
              : k === 'act' ? <Chevron open={line.open} /> : null}
          </span>
        ))}
      </div>
    );
  }
  const { entry } = line;
  const isOpen = entry.id === props.openId;
  const below = isOpen && props.opened !== null;
  const open = (): void => props.onOpen(entry);
  const bare = line.inFold;
  const spanned = 1 + tracks.filter((k) => SIDES.includes(k) && !LEFT_OUT[space].includes(k)).length;
  return (
    <>
      <div className={rowClass(line, props)} role="row" data-entry={entry.id} {...onRow(open)}>
        {/* Opened, the lines below name the accounts: the text has their room. */}
        {tracks.filter((k) => !below || !SIDES.includes(k)).map((k) => (
          <span key={k} role="cell" className={`jl-c jl-c--${k}`} {...(below && k === 'text' && spanned > 1 ? { 'aria-colspan': spanned, style: { gridColumn: 'span var(--jl-span)' } } : {})}>
            {k === 'date' ? <DateWords text={shortDay(entry.date, props.year)} shown={line.showDate} />
              : k === 'number' ? <span className="t-num jl-dim">{entry.number ?? ''}</span>
              : k === 'text' ? <><EntryWords entry={entry} open={isOpen} onOpen={open} />{props.byDay && entry.status !== 'posted' && <span className="jl-dim t-num">{shortDay(entry.date, props.year)}</span>}<Marks entry={entry} byDay={props.byDay} said={below} /></>
              : k === 'debit' ? (bare ? null : <Side account={entry.debitAccount} named={line.names.debit} />)
              : k === 'arrow' ? (bare ? null : <Arrow />)
              : k === 'credit' ? (bare ? null : <Side account={entry.creditAccount} named={line.names.credit} />)
              : k === 'receipt' ? (below && saidBelow(entry, props)) ? null : <ReceiptMark entry={entry} onOpen={open} onAttach={props.onAttach} />
              : k === 'amount' ? <Amount entry={entry} />
              : k === 'act' ? <Chevron open={below} /> : null}
          </span>
        ))}
      </div>
      {below && <Across phone={false}>{props.opened}</Across>}
    </>
  );
}

function PhoneLine({ line, ...props }: JournalListProps & { line: JournalLine }) {
  const { t } = useI18n();
  if (line.t === 'group') return null;
  if (line.t === 'more') return <Across phone={props.phone}><More line={line} onMore={props.onMore} /></Across>;
  const receipts = props.columns.includes('receipt');
  const sides = props.columns.includes('debit');
  if (line.t === 'fold') {
    const { fold } = line;
    const toggle = (): void => props.onToggleFold(fold.key);
    return (
      <div className={`jl-row jl-row--fold${line.open ? ' jl-row--in' : ''}`} role="listitem" {...onRow(toggle)}>
        <span className="jl-c jl-c--text"><FoldWords fold={fold} open={line.open} onToggle={toggle} /></span>
        <span className="jl-c jl-c--amount t-num">{figure(fold.sum)}</span>
        <span className="jl-second">
          <span className="t-num jl-dim">{shortSpan(fold.from, fold.to, props.year, (from, to) => t('journal.period.range', { from, to }))}</span>
          {sides && <Sides debit={fold.debitAccount} credit={fold.creditAccount} />}
        </span>
        <span className="jl-c jl-c--amount">{receipts && <FoldReceipts fold={fold} />}<Chevron open={line.open} /></span>
      </div>
    );
  }
  const { entry } = line;
  const isOpen = entry.id === props.openId;
  const open = (): void => props.onOpen(entry);
  return (
    <>
      <div className={rowClass(line, props)} role="listitem" data-entry={entry.id} {...onRow(open)}>
        <span className="jl-c jl-c--text"><EntryWords entry={entry} open={isOpen} onOpen={open} /></span>
        <span className="jl-c jl-c--amount"><Amount entry={entry} /></span>
        <span className="jl-second">
          {(entry.status !== 'posted' || (!props.byDay && !line.inFold)) && <span className="t-num jl-dim">{shortDay(entry.date, props.year)}</span>}
          {entry.number != null && <span className="t-num jl-dim">{entry.number}</span>}
          {sides && !line.inFold && !isOpen && <Sides debit={entry.debitAccount} credit={entry.creditAccount} />}
          <Marks entry={entry} byDay={props.byDay} said={isOpen} />
        </span>
        <span className="jl-c jl-c--amount">{receipts && !(isOpen && saidBelow(entry, props)) && <ReceiptMark entry={entry} onOpen={open} onAttach={props.onAttach} />}</span>
      </div>
      {isOpen && props.opened !== null && <Across phone>{props.opened}</Across>}
    </>
  );
}

// --- the cells ------------------------------------------------------------------------------------------------

function DateWords({ text, shown }: { text: string; shown: boolean }) {
  // Said once per run of the same day; the others keep it for whoever asks (a pointer, a screen reader).
  return shown ? <span className="t-num">{text}</span> : <Tooltip content={text}><span className="jl-again"><span className="visually-hidden">{text}</span></span></Tooltip>;
}

function EntryWords({ entry, open, onOpen }: { entry: JournalEntry; open: boolean; onOpen: () => void }) {
  const { t } = useI18n();
  const text = entryWords(t, entry);
  const partner = entry.partner ?? '';
  const both = partner !== '' && !text.toLocaleLowerCase().includes(partner.toLocaleLowerCase());
  return (
    <button type="button" className="jl-text jl-cut" aria-expanded={open} title={both ? `${text}, ${partner}` : text} onClick={onOpen}>
      {text}
      {both && <span className="jl-dim"> {partner}</span>}
    </button>
  );
}

function FoldWords({ fold, open, onToggle }: { fold: JournalFold; open: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="jl-text jl-cut" aria-expanded={open} onClick={onToggle}>
      <b className="t-num">{fold.count}</b> {kindWords(t, fold.kind, true)}
    </button>
  );
}

/** `said`: the opened booking below shows its notes, so the row does not count them. */
function Marks({ entry, byDay, said }: { entry: JournalEntry; byDay: boolean; said: boolean }) {
  const { t } = useI18n();
  const notes = entry.noteCount ?? 0;
  return (
    <>
      {entry.status !== 'posted' && !byDay && <span className="jl-mark"><EditGlyph size={16} aria-hidden="true" />{t('entry.status.draft')}</span>}
      {entry.reversedBy != null && !said && <span className="jl-mark"><ReversalGlyph />{t('journal.reversedTag')}</span>}
      {entry.reverses != null && !said && <span className="jl-mark"><ReversalGlyph />{t('journal.reversalTag')}</span>}
      {notes > 0 && !said && (
        <Tooltip content={t(notes === 1 ? 'journal.noteOne' : 'journal.noteMany', { count: notes })}>
          <span className="jl-mark t-num" role="img" aria-label={t(notes === 1 ? 'journal.noteOne' : 'journal.noteMany', { count: notes })}>
            <CommentGlyph size={16} aria-hidden="true" />{notes > 1 ? notes : ''}
          </span>
        </Tooltip>
      )}
    </>
  );
}

function Side({ account, named }: { account: JournalSideAccount | null | undefined; named: boolean }) {
  const { t } = useI18n();
  if (account === null || account === undefined) return null;
  return (
    <>
      <AccountWords number={account.number} name={account.name} named={named} />
      {account.more > 0 && <Tooltip content={t(account.more === 1 ? 'journal.moreAccount' : 'journal.moreAccounts', { count: account.more })}><span className="jl-dim t-num">+{account.more}</span></Tooltip>}
    </>
  );
}

function Sides({ debit, credit }: { debit: JournalSideAccount | null | undefined; credit: JournalSideAccount | null | undefined }) {
  const none: NameShown = { debit: false, credit: false };
  return <><Side account={debit} named={none.debit} /><Arrow /><Side account={credit} named={none.credit} /></>;
}

function Arrow() {
  const { t } = useI18n();
  return <span className="jl-glyph jl-faint" role="img" aria-label={t('entry.satzAn')}><ArrowAnGlyph size={16} /></span>;
}

function Chevron({ open }: { open: boolean }) {
  return <span className="jl-glyph jl-dim" aria-hidden="true">{open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}</span>;
}

function Amount({ entry }: { entry: JournalEntry }) {
  // An empty draft says no figure: without a line there is neither an amount nor a currency.
  if (typeof entry.currency !== 'string' || typeof entry.total !== 'number') return null;
  const base = listedBaseTotal(entry);
  // The head says the books' currency. A foreign booking the books hold no value for yet says its own, never a bare figure.
  if (base === null && typeof entry.baseCurrency === 'string' && entry.baseCurrency !== entry.currency) return <span className="t-num"><span className="jl-dim">{entry.currency}</span> {figure(entry.total)}</span>;
  return <span className="t-num">{base !== null && <span className="jl-dim jl-foreign">{entry.currency} {figure(entry.total)}</span>}{figure(base === null ? entry.total : base.baseTotal)}</span>;
}

function ReceiptMark({ entry, onOpen, onAttach }: { entry: JournalEntry; onOpen: () => void; onAttach: ((entry: JournalEntry) => void) | null }) {
  const { t } = useI18n();
  const receipt = entry.receipt;
  if (receipt === undefined || receipt.state === 'none') return null;
  if (receipt.state === 'missing') {
    const said = <><AttachGlyph size={16} aria-hidden="true" />{t('journal.missing')}</>;
    if (onAttach === null) return <span className="jl-clip jl-clip--missing">{said}</span>;
    return <Tooltip content={t('journal.attach')}><button type="button" className="jl-clip jl-clip--missing" aria-label={t('journal.missingAttach')} onClick={() => onAttach(entry)}>{said}</button></Tooltip>;
  }
  const label = receipt.count > 1 ? t('journal.receipts', { count: receipt.count }) : t('journal.receipt');
  return <Tooltip content={label}><button type="button" className="jl-clip t-num" aria-label={label} onClick={onOpen}><AttachGlyph size={16} aria-hidden="true" />{receipt.count > 1 ? receipt.count : ''}</button></Tooltip>;
}

/** The opened booking asks for its receipt with a button, so its row does not say «fehlt» as well. */
const saidBelow = (entry: JournalEntry, { canSeeFiles, onAttach }: Pick<JournalListProps, 'canSeeFiles' | 'onAttach'>): boolean =>
  entry.status === 'posted' && ((canSeeFiles && entry.receipt?.state === 'attached') || (canSeeFiles && onAttach !== null && entry.receipt?.state === 'missing'));

function FoldReceipts({ fold }: { fold: JournalFold }) {
  const { t } = useI18n();
  if (fold.missingReceipts === 0) return null;
  return <span className="jl-clip jl-clip--missing t-num"><AttachGlyph size={16} aria-hidden="true" />{t(fold.missingReceipts === fold.count ? 'journal.missingAll' : fold.missingReceipts === 1 ? 'journal.missingOne' : 'journal.missingMany', { count: fold.missingReceipts })}</span>;
}

function More({ line, onMore }: { line: Extract<JournalLine, { t: 'more' }>; onMore: (fold: string | null) => void }) {
  const { t } = useI18n();
  return (
    <div className="jl-more">
      <button type="button" className="btn btn--secondary btn--sm" onClick={() => onMore(line.fold)}>
        {t('journal.showMore', { count: Math.min(200, line.of - line.shown), total: line.of })}
      </button>
    </div>
  );
}

// --- the widths ----------------------------------------------------------------------------------------------

/** The grip on a head's edge: a drag, or the arrow keys, sets the width; the gear's reset gives it back to the list. */
function WidthHandle({ column, label, widths }: { column: ColumnKey; label: string; widths: ColumnWidthsApi }) {
  const { t } = useI18n();
  const widthOf = (el: Element): number => el.closest('.jl-h')?.getBoundingClientRect().width ?? 0;
  // What it measures now, for a screen reader: the column follows its content until someone sets it.
  const grip = useRef<HTMLSpanElement | null>(null);
  const [now, setNow] = useState<number>(MIN_COLUMN_PX);
  const set = widths.widths[column];
  useLayoutEffect(() => {
    if (grip.current !== null) setNow(Math.round(widthOf(grip.current)));
  }, [set]);
  const onDown = (event: PointerEvent<HTMLSpanElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const held = event.currentTarget;
    const from = { x: event.clientX, width: widthOf(held) };
    held.setPointerCapture(event.pointerId);
    const move = (e: globalThis.PointerEvent): void => widths.setWidth(column, clampColumnWidth(from.width + e.clientX - from.x));
    const up = (): void => {
      held.removeEventListener('pointermove', move);
      held.removeEventListener('pointerup', up);
      held.removeEventListener('pointercancel', up);
      widths.commit();
    };
    held.addEventListener('pointermove', move);
    held.addEventListener('pointerup', up);
    held.addEventListener('pointercancel', up);
  };
  const onKey = (event: KeyboardEvent<HTMLSpanElement>): void => {
    const by = event.key === 'ArrowRight' ? COLUMN_KEY_STEP : event.key === 'ArrowLeft' ? -COLUMN_KEY_STEP : 0;
    if (by === 0) return;
    event.preventDefault();
    widths.setWidth(column, clampColumnWidth(widthOf(event.currentTarget) + by));
    widths.commit();
  };
  return <span ref={grip} className="jl-grip" role="separator" aria-orientation="vertical" aria-valuenow={set ?? now} aria-valuemin={MIN_COLUMN_PX} aria-valuemax={MAX_COLUMN_PX} aria-label={t('journal.width', { column: label })} tabIndex={0} onPointerDown={onDown} onKeyDown={onKey} />;
}

/**
 * The tracks: each as wide as what it holds. Too narrow a window takes from the accounts first and then from the text.
 * While a filter is set the widths of the whole list stay, so narrowing it moves no column.
 */
function useTracks(ref: { current: HTMLDivElement | null }, tracks: readonly Track[], set: Readonly<Record<string, number>>, filtered: boolean, off: boolean, lines: readonly JournalLine[]): Room {
  const [space, setSpace] = useState<Room>('names');
  const rest = useRef<{ of: string; space: Room; px: Partial<Record<Track, number>> } | null>(null);
  const signature = `${tracks.join()}|${JSON.stringify(set)}`;
  useLayoutEffect(() => {
    const grid = ref.current;
    if (grid === null || off) return undefined;
    const fit = (): void => {
      const own = (k: Track): string | null => (set[k] !== undefined ? `${Math.round(set[k])}px` : null);
      const room = grid.clientWidth - 2 * GAP;
      if (room <= 0) return;
      const of = `${signature}|${room}`;
      let shown = tracks;
      const write = (px: Partial<Record<Track, number>>): void => {
        grid.style.gridTemplateColumns = shown.map((k) => own(k) ?? (px[k] !== undefined ? `${px[k]}px` : TRACK[k])).join(' ');
      };
      const show = (space: Room): void => {
        shown = tracks.filter((k) => !LEFT_OUT[space].includes(k));
        setSpace(space);
        // At once, not with the next draw: the widths are measured right after this.
        grid.style.setProperty('--jl-span', String(1 + shown.filter((k) => SIDES.includes(k)).length));
        grid.classList.toggle('jl-grid--numbers', space === 'numbers');
        grid.classList.toggle('jl-grid--short', space === 'short');
      };
      if (filtered && rest.current?.of === of) {
        show(rest.current.space);
        write(rest.current.px);
        return;
      }
      let natural: Partial<Record<Track, number>> = {};
      let over = 0;
      let space: Room = 'names';
      const measure = (next: Room): void => {
        space = next;
        show(next);
        natural = {};
        grid.style.gridTemplateColumns = shown.map((k) => own(k) ?? (k === 'act' || k === 'arrow' ? TRACK[k] : 'max-content')).join(' ');
        const now = getComputedStyle(grid).gridTemplateColumns.split(' ').map(Number.parseFloat);
        shown.forEach((k, i) => {
          if (k !== 'act' && k !== 'arrow') natural[k] = Math.ceil(now[i] ?? 0);
        });
        over = shown.reduce((sum, k) => sum + (natural[k] ?? 16), 0) + (next === 'names' ? GAP : GAP_NUMBERS) * (shown.length - 1) - room;
      };
      const give = (gives: Gives): void => gives.forEach(([keys, least]) => {
        const giving = keys.filter((k) => natural[k] !== undefined && own(k) === null);
        while (over > 0) {
          // The widest gives first, so two accounts end up alike and neither goes below what still reads.
          const widest = giving.reduce<Track | null>((w, k) => (w === null || (natural[k] ?? 0) > (natural[w] ?? 0) ? k : w), null);
          if (widest === null || (natural[widest] ?? 0) <= least) break;
          natural[widest] = (natural[widest] ?? 0) - 1;
          over -= 1;
        }
      });
      measure('names');
      give(GIVES);
      if (over > 0) {
        measure('numbers');
        give(GIVES_NUMBERS);
      }
      if (over > 0) {
        measure('short');
        give(GIVES_SHORT);
      }
      // Room to spare goes to the text, so the amounts keep the right edge whatever the period holds.
      if (over < 0 && natural.text !== undefined && own('text') === null) natural.text -= over;
      if (!filtered) rest.current = { of, space, px: natural };
      write(natural);
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    let width = grid.clientWidth;
    const observer = new ResizeObserver(() => {
      if (grid.clientWidth === width) return;
      width = grid.clientWidth;
      fit();
    });
    observer.observe(grid);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, filtered, off, lines]);
  return space;
}
