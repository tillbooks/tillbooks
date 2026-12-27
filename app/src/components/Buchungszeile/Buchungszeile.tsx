/**
 * D215 (owner, 20.11.2026, direction B "Buchungssatz"): THE ONE TRANSACTION LINE, the same on Bank, Pendenzen and
 * the Übersicht's Vorschläge; only the frame around it differs (DESIGN.md "The Buchungszeile").
 *
 *  - CLOSED: the date, the counterparty, the booking text in full ink, what it books (the rule's name or the
 *    agent's account, ONE source glyph: a filled star for a rule, the agent mark for the agent), the signed
 *    amount, the actions column. No MWST column: the code lives with its leg.
 *  - OPEN: on the same row line the booking text becomes its field and "what it books" becomes the rule dropdown;
 *    under it the legs, Soll | Haben | MWST | Betrag (Soll and Haben in their own columns with the account's
 *    number and name), the legs a person may change as fields, the bank side and the derived VAT legs plain, a
 *    plus in a ring adds a leg (Aufteilen); the facts (Valuta, the bank's own text when it differs, the original
 *    currency and rate, the reference as a quiet copy button, the Beleg) on the left, the rare actions as icons
 *    under them (`lines.rare_actions`).
 *  - ONE ground, ONE ink, ONE type scale: the open line `--t-bg-soft`, fields `--t-bg-elev`; text `--t-text`,
 *    support `--t-text-dim`; 14, 13 and 12 px. Brass only on the commit and focus. A hovered row is one tint.
 *
 * This file only LAYS OUT. What a line books, how its commit decides and which verb runs are the host's (Bank's
 * `BankLedgerLine`, Pendenzen's `PendenzLine` in its full mode): every cell that acts is handed in as a node.
 * The column template is one CSS variable shared by every row of a list (`BzList`), so dates and amounts align
 * from row to row; a narrow list (a phone, a narrow card) goes to two and three lines, never cutting mid-word.
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode, type Ref } from 'react';

import { formatDate, formatMoney, formatPrefsNow, useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { AgentMarkGlyph, ClockGlyph, InvoiceGlyph, PayoutGlyph, SparkGlyph, StatusChangedGlyph, StatusWarnGlyph, VOCABULARY, NoneGlyph, WarnTriangleGlyph } from '../icons';
import { CopyButton } from '../CopyButton';
import { IconButton } from '../IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../OverflowMenu';
import { Select, type SelectGroup } from '../Select';
import { SignedAmount } from '../SignedAmount';
import { Tooltip } from '../Tooltip';
import './Buchungszeile.css';
import { bookThisYear } from '../../lib/bookDay';

const StarGlyph = VOCABULARY.rule.glyph;
const CopyGlyph = VOCABULARY.copy.glyph;

// --- the amount -------------------------------------------------------------------------------------------

/**
 * A signed amount: the currency dim and small, the minus against the figure in `--t-danger` (the sign only),
 * money in a small `--t-success` plus (`plus`), the figure in ink, tabular. The sign is text a screen reader reads.
 */
export function BzAmount({ minor, currency, showCurrency = true, plus = true }: { minor: number; currency: string; showCurrency?: boolean; plus?: boolean }) {
  // D216 W4: the one signed amount, so `appearance.amount_sign` and `money.incoming_plus` reach the line too.
  return <SignedAmount minor={minor} currency={currency} showCurrency={showCurrency} plus={plus} cls="bz-amount" />;
}

// --- what it books ----------------------------------------------------------------------------------------

/** Where the booking comes from: one glyph, its words on hover. UI pilot: a payout's statement, an open invoice. */
export type BzSource = 'rule' | 'agent' | 'new' | 'payout' | 'item' | null;

/**
 * UI pilot, side-by-side round 1 (item 4): one glyph per source (the pick): the rule's filled star, the agent's spark,
 * the payout's statement, the invoice. `pilot` false keeps the line's earlier marks (Bank, the Übersicht card).
 */
function SourceGlyphOf({ source, pilot }: { source: Exclude<BzSource, null>; pilot: boolean }) {
  if (source === 'payout') return <PayoutGlyph size={16} />;
  if (source === 'item') return <InvoiceGlyph size={16} />;
  if (source === 'agent') return pilot ? <SparkGlyph size={16} /> : <AgentMarkGlyph size={16} />;
  return <StarGlyph size={16} {...(source === 'rule' ? { fill: 'currentColor' } : {})} />;
}

export interface BzBooks {
  /** The account number, shown dim before the words ("6570"), or null. */
  code?: string | null;
  /** The words: the rule's name, the account's name, "Rechnung R-2026-041", "Konto wählen". */
  words: string;
  source: BzSource;
  /** The glyph's words (the rule's match, "Der Agent schlägt das vor"). */
  sourceTip?: string;
  /** Nothing chosen yet: the words in support ink. */
  empty?: boolean;
  /** 20.12.2026 (`lines.missing_mark`): an open line a person can book that still lacks its account: a warn glyph, never colour alone. */
  missing?: boolean;
  /** A42 section 19: the mark of a line that asks which payout it is, a triangle as on the picked page (default: the round mark). */
  missingMark?: 'triangle';
  /** The hover words of the missing mark and of the words (A42 section 19: why the line asks), else the words themselves. */
  missingTip?: string;
  /** A42 section 19: a person said the line is no payout and chose no account yet: a barred circle before the words. */
  none?: boolean;
  /** The hover words of the words where they are not the words themselves («Von dir gewählt»). */
  wordsTip?: string;
  /** Figures in the words stand in columns (a payout's number, as on the picked page). */
  figures?: boolean;
}

export function BzSourceGlyph({ source, tip, pilot = false }: { source: BzSource; tip: string; pilot?: boolean }) {
  if (source === null) return null;
  return (
    <Tooltip content={tip} align="start">
      <span className={`bz-src bz-src--${source}`} data-source={source} tabIndex={-1}>
        <SourceGlyphOf source={source} pilot={pilot} />
        <span className="visually-hidden">{tip}</span>
      </span>
    </Tooltip>
  );
}

function BooksCell({ books, staleWord = null, sizer = false, pilot = false }: { books: BzBooks; staleWord?: string | null; sizer?: boolean; pilot?: boolean }) {
  const t = useT();
  const tip = books.sourceTip ?? (books.source === 'rule' ? t('lines.source.rule') : books.source === 'agent' ? t('lines.source.agent') : books.source === 'payout' ? t('lines.source.payout') : books.source === 'item' ? t('lines.source.item') : t('lines.source.new'));
  const words = `${books.code !== undefined && books.code !== null && books.code !== '' ? `${books.code} ` : ''}${books.words}`;
  return (
    <span className={`bz-books${books.empty === true ? ' bz-books--empty' : ''}${books.missingMark === 'triangle' ? ' bz-books--ask' : ''}${books.figures === true ? ' bz-books--figures' : ''}`} {...(sizer ? {} : { 'data-books': '' })}>
      {/* The open row's sizer draws the same glyph box, without its tooltip (it is never seen or read). */}
      {sizer ? (
        books.source !== null && (
          <span className="bz-src">
            <SourceGlyphOf source={books.source} pilot={pilot} />
          </span>
        )
      ) : (
        <BzSourceGlyph source={books.source} tip={tip} pilot={pilot} />
      )}
      {books.missing === true && (
        <span className="bz-missing" data-missing="" {...(books.missingTip !== undefined ? { title: books.missingTip } : { 'aria-hidden': true })}>
          {books.missingMark === 'triangle' ? <WarnTriangleGlyph size={18} strokeWidth={2.1} style={{ margin: -1 }} /> : <StatusWarnGlyph size={16} />}
        </span>
      )}
      {books.none === true && (
        <span className="bz-none" data-no-payout="" aria-hidden="true">
          <NoneGlyph size={16} strokeWidth={2.4} />
        </span>
      )}
      <span className="bz-books__words" title={books.missingTip ?? books.wordsTip ?? words}>
        {books.code !== undefined && books.code !== null && books.code !== '' && <span className="bz-no t-num">{books.code}</span>}
        {books.words}
      </span>
      {/* Z7 `lines.stale_mark = word`: the word after the account, the full words on hover. */}
      {staleWord !== null && (
        <span className="bz-stale-word" data-stale="">
          {t('lines.staleWord')}
        </span>
      )}
    </span>
  );
}

// --- the look: the person's choices, one context per list -------------------------------------------------

/** D216: the person's choices that shape every list of lines (`lines.*`, `money.currency_code`, `appearance.list_date`). */
export interface BzLook {
  /** Z1: `content` (every column as wide as its longest entry) or `ratio` (D215's fixed shares). */
  columns: 'content' | 'ratio';
  /** Z1: the free space at the row's end, or before the amount; or (UI pilot) in the booking text's column. */
  spare: 'end' | 'before_amount' | 'text';
  /** Z8: the currency code on every row, or only in the head and on a foreign row. */
  currency: 'every_row' | 'head_or_foreign';
  /** Z3: on a phone the actions under the amount, or to the right across both lines. */
  phoneActs: 'under_amount' | 'centred';
  /** D262: a phone row's second line, `lines.phone_meta`. */
  phoneMeta: 'text' | 'account';
  /** D262 round 3: in a full row (free space in the text), the account yields first, or the text (`lines.cut_first`). */
  cutFirst: 'account' | 'text';
  /**
   * D262 round 3, item 1 (`lines.account_room`): `spare` gives "Buchen auf" the room nothing uses (the actions column
   * as wide as its widest row's buttons, the date's head over the empty mark column, a rule's one account without
   * "Auf"); `kept` keeps every column's reserve.
   */
  room: 'spare' | 'kept';
  /** Z5: on a phone the pick boxes only in a select mode, or always. */
  phoneSelect: 'mode' | 'always';
  /** Z7: a changed rule as one glyph before the date, or the word after the account. */
  stale: 'glyph' | 'word';
  /** Z2: the rare actions of an open line under the row buttons, in the menu, or under the facts. */
  rare: 'actions_column' | 'menu' | 'bottom_left';
  /** Z9: dates in lists as TT.MM. (the year where it differs), or the full date. */
  listDate: 'short' | 'full';
  /** Z2: the open line's text field across the text and account columns, the rule on the legs' first line; or both on the row. */
  openFields: 'text_wide' | 'row_line';
  /**
   * D261 (`lines.open_layout`, the owner's pick A "Zwei Zeilen"): the opened line in two rows, the booking text and the
   * rule field (each under its head) on top, Soll, an, Haben written out in full under them, then MWST and Betrag; or
   * the layout before (`one_row`), the step's name beside Soll and Haben on fixed tracks.
   */
  openLayout: 'two_rows' | 'one_row';
}

export const BZ_LOOK_DEFAULT: BzLook = { columns: 'content', spare: 'end', currency: 'every_row', phoneActs: 'under_amount', phoneMeta: 'text', cutFirst: 'account', room: 'spare', phoneSelect: 'mode', stale: 'glyph', rare: 'actions_column', listDate: 'short', openFields: 'text_wide', openLayout: 'two_rows' };

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);

/** The person's look, read from the preferences (each one a setting with its default, D172). */
export function useBzLook(): BzLook {
  const [columns] = usePref<string>('lines.columns');
  const [spare] = usePref<string>('lines.spare_space');
  const [currency] = usePref<string>('money.currency_code');
  const [phoneActs] = usePref<string>('lines.phone_actions');
  const [phoneMeta] = usePref<string>('lines.phone_meta');
  const [cutFirst] = usePref<string>('lines.cut_first');
  const [room] = usePref<string>('lines.account_room');
  const [phoneSelect] = usePref<string>('lines.phone_select');
  const [stale] = usePref<string>('lines.stale_mark');
  const [rarePlace] = usePref<string>('lines.rare_place');
  // D215's `lines.rare_actions = menu` keeps its meaning beside D216's place: a person who chose the menu keeps it.
  const [rareActions] = usePref<string>('lines.rare_actions');
  const [listDate] = usePref<string>('appearance.list_date');
  const [openFields] = usePref<string>('lines.open_fields');
  const [openLayout] = usePref<string>('lines.open_layout');
  return {
    columns: pick(columns, ['content', 'ratio'], 'content'),
    spare: pick(spare, ['end', 'before_amount', 'text'], 'end'),
    currency: pick(currency, ['every_row', 'head_or_foreign'], 'every_row'),
    phoneActs: pick(phoneActs, ['under_amount', 'centred'], 'under_amount'),
    phoneMeta: pick(phoneMeta, ['text', 'account'], 'text'),
    cutFirst: pick(cutFirst, ['account', 'text'], 'account'),
    room: pick(room, ['spare', 'kept'], 'spare'),
    phoneSelect: pick(phoneSelect, ['mode', 'always'], 'mode'),
    stale: pick(stale, ['glyph', 'word'], 'glyph'),
    rare: rareActions === 'menu' ? 'menu' : pick(rarePlace, ['actions_column', 'menu', 'bottom_left'], 'actions_column'),
    listDate: pick(listDate, ['short', 'full'], 'short'),
    openFields: pick(openFields, ['text_wide', 'row_line'], 'text_wide'),
    openLayout: pick(openLayout, ['two_rows', 'one_row'], 'two_rows'),
  };
}

interface BzListContext {
  look: BzLook;
  /** The list's home currency: under `head_or_foreign` only another currency shows on a row. */
  baseCurrency: string;
  /** The list is a phone's (narrower than 720px): two lines a row, the rare acts and Ablehnen in the ⋯ menu. */
  narrow: boolean;
  /** D271 (`bank.receipt_column`): the list carries the receipt column (a cell between the amount and the actions). */
  receipt?: boolean;
}

const BzContext = createContext<BzListContext>({ look: BZ_LOOK_DEFAULT, baseCurrency: 'CHF', narrow: false });

/**
 * D271 (`bank.receipt_column`, default `on`): does a list of bank lines show the receipt column? A host asks for it
 * (`receipt` on `BzGrid` and `BzLookScope`); the person's setting may turn it off.
 */
export function useReceiptColumn(asked: boolean): boolean {
  const [pref] = usePref<string>('bank.receipt_column');
  return asked && pref !== 'off';
}

/** Is the receipt column on in the list this line sits in? */
export function useBzReceipt(): boolean {
  return useContext(BzContext).receipt === true;
}

/** The list's width under the phone breakpoint (the same 720px the stylesheet's container query uses). */
export const BZ_NARROW_PX = 720;

/** D261: the person's layout of an opened line (`lines.open_layout`), for the booking inside it (`BzBooking`). */
export function useBzOpenLayout(): BzLook['openLayout'] {
  return useContext(BzContext).look.openLayout;
}

/** Is this line's list a phone's? A host moves Ablehnen into the ⋯ menu there (Z3 B: only ✓ and ⋯ on line 2). */
export function useBzNarrow(): boolean {
  return useContext(BzContext).narrow;
}

/** `lines.account_room` of the list a line sits in: `spare` shows a rule's one account without "Auf" (the head says it). */
export function useBzRoom(): BzLook['room'] {
  return useContext(BzContext).look.room;
}

/**
 * D262 round 3, item 1 (`lines.account_room = spare`): the actions column as wide as the most buttons a row of the list
 * shows, the head's tools included. Measured off the rows (each button keeps its 28px, so the sum does not depend on
 * the column's width). Each line keeps its last measure while the list stays (`key` resets them): a line that loads
 * with a button it then loses gives the room back, and a filter that hides the lines with the most buttons moves no
 * column. 0 while nothing measures (a test runner): the host's reserve then holds.
 */
function useActsFit(grid: { current: HTMLElement | null }, on: boolean, key: unknown): number {
  const [fit, setFit] = useState(0);
  const seen = useRef(new Map<string | Element, number>());
  useLayoutEffect(() => {
    seen.current = new Map();
    setFit(0);
  }, [key]);
  useLayoutEffect(() => {
    const el = grid.current;
    if (!on || el === null || typeof MutationObserver === 'undefined') return undefined;
    const read = () => {
      for (const cell of el.querySelectorAll<HTMLElement>('.bz-row > .bz-c--acts, .bz-head > .bz-c--acts')) {
        const parts = [...cell.children].filter((c) => c.getBoundingClientRect().width > 0);
        const used = Math.ceil(parts.reduce((n, c) => n + c.getBoundingClientRect().width, 0) + 4 * Math.max(0, parts.length - 1));
        const line = cell.closest<HTMLElement>('.bz')?.dataset.line;
        if (used > 0) seen.current.set(line ?? (cell.closest('.bz-head') !== null ? 'head' : cell), used);
      }
      const widest = Math.max(0, ...seen.current.values());
      if (widest > 0) setFit(widest);
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(el, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [grid, on, key]);
  return on ? fit : 0;
}

/** Measures a list box against the phone breakpoint (no ResizeObserver, as in a test runner: never narrow). */
export function useNarrowBox(ref: { current: HTMLElement | null }): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => setNarrow(el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().width < BZ_NARROW_PX);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return narrow;
}

/**
 * Z9 (`appearance.list_date`): a date in a list. `short`: "17.11.", the year only when it is not this year
 * ("28.12.2025"); `full`: the date in the person's format. Takes an ISO date or a Swiss "17.11.2026".
 */
export function bzListDate(date: string | null | undefined, style: BzLook['listDate'] = 'short', today: Date = new Date()): string {
  if (date === null || date === undefined || date === '') return '';
  const iso = /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(0, 10) : (() => {
    const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(date);
    return m === null ? null : `${m[3]}-${m[2]}-${m[1]}`;
  })();
  if (iso === null) return date;
  if (style === 'full' || Number(iso.slice(0, 4)) !== bookThisYear(today)) return formatDate(iso);
  const format = formatPrefsNow().dateFormat;
  if (format === 'iso') return `${iso.slice(5, 7)}-${iso.slice(8, 10)}`;
  if (format === 'us') return `${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;
}

// --- the list ---------------------------------------------------------------------------------------------

export interface BzGridProps {
  /** The pick box column (Bank's open tab, Pendenzen's batch). */
  box?: boolean;
  /** Z5: the list is in its select mode (the boxes show on a phone under `lines.phone_select = mode`). */
  selecting?: boolean;
  /**
   * The actions column's width in px: n buttons of 28px, 4px between (three: 92). Under `lines.account_room = spare`
   * the reserve only until the rows are measured: then as wide as the most buttons a row shows.
   */
  actsWidth?: number;
  /** What resets the measured actions width (another account, another tab). */
  actsKey?: unknown;
  /** The list's home currency (Z8 `head_or_foreign`). */
  baseCurrency?: string;
  label?: string;
  /** `list` (the default) when the children are lines; none when the host's own lists sit inside. */
  role?: 'list' | null;
  /**
   * UI pilot: this list's own default for the free space (`lines.spare_space`), used while the person kept the
   * setting's default. Pendenzen gives it to the bank's text (`text`); Bank keeps the setting's default.
   */
  spareDefault?: BzLook['spare'];
  className?: string;
  /** Attributes for the grid itself (a key handler, a test handle). */
  gridProps?: HTMLAttributes<HTMLDivElement>;
  /** D271: a list of bank lines asks for the receipt column (shown unless `bank.receipt_column = off`). */
  receipt?: boolean;
  children: ReactNode;
}

/**
 * D216 Z1: ONE grid per list. Every row of the list is a subgrid of it (`.bz`, `.bz-row`, `.bz-strip`, and any host
 * wrapper marked `bz-sub`), so each column is as wide as its longest entry across all rows and the dates, the
 * amounts and the actions line up. The outer box is the size container the phone and narrow-card rules query (a
 * container may never sit inside the subgrid chain: containment ends a subgrid).
 */
export function BzGrid({ box = false, selecting = false, actsWidth = 92, actsKey, baseCurrency = 'CHF', label, role = 'list', className, gridProps, spareDefault, receipt: receiptAsked = false, children }: BzGridProps) {
  const own = useBzLook();
  const receipt = useReceiptColumn(receiptAsked);
  const [, , spareMeta] = usePref<string>('lines.spare_space');
  const look: BzLook = spareDefault !== undefined && spareMeta.isDefault ? { ...own, spare: spareDefault } : own;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const narrow = useNarrowBox(boxRef);
  const fit = useActsFit(boxRef, look.room === 'spare', actsKey);
  return (
    <BzContext.Provider value={{ look, baseCurrency, narrow, receipt }}>
      <div className="bz-list" ref={boxRef} style={{ ['--bz-acts' as string]: `${fit > 0 ? fit : actsWidth}px` }}>
        <div
          {...gridProps}
          className={['bz-grid', box ? 'bz-grid--box' : '', className ?? '', gridProps?.className ?? ''].filter(Boolean).join(' ')}
          data-bz-cols={look.columns}
          data-bz-spare={look.spare}
          data-bz-cur={look.currency}
          data-bz-phone-acts={look.phoneActs}
          data-bz-star={actsWidth >= 124 ? 'on' : undefined}
          data-bz-phone-meta={look.phoneMeta}
          data-bz-cut={look.cutFirst}
          data-bz-room={look.room}
          data-bz-select={box && (selecting || look.phoneSelect === 'always') ? 'on' : undefined}
          data-bz-receipt={receipt ? 'on' : undefined}
          {...(role !== null ? { role } : {})}
          aria-label={label}
        >
          {children}
        </div>
      </div>
    </BzContext.Provider>
  );
}

/**
 * The person's look for lines outside a `BzGrid` that copy its columns (the Übersicht card's further rows, whose
 * region is size-contained and so may not be a subgrid).
 */
export function BzLookScope({ baseCurrency = 'CHF', narrow = false, receipt: receiptAsked = false, children }: { baseCurrency?: string; narrow?: boolean; receipt?: boolean; children: ReactNode }) {
  const look = useBzLook();
  const receipt = useReceiptColumn(receiptAsked);
  return <BzContext.Provider value={{ look, baseCurrency, narrow, receipt }}>{children}</BzContext.Provider>;
}

/**
 * Keeps a second grid (`follower`) on the columns of a list's one grid (`leader`): the leader's computed tracks,
 * line names included, are copied onto the follower while it cannot be a subgrid (it is size-contained). Released
 * (`active = false`), the follower falls back to its own rules (a subgrid again).
 */
export function useBzColumnsFrom(scope: { current: HTMLElement | null }, leaderSelector: string, followerSelector: string, active: boolean, key: unknown): void {
  useLayoutEffect(() => {
    const root = scope.current;
    const leader = root?.querySelector<HTMLElement>(leaderSelector) ?? null;
    const follower = root?.querySelector<HTMLElement>(followerSelector) ?? null;
    if (leader === null || follower === null) return undefined;
    if (!active) {
      follower.style.gridTemplateColumns = '';
      follower.style.columnGap = '';
      return undefined;
    }
    const copy = () => {
      const style = window.getComputedStyle(leader);
      follower.style.gridTemplateColumns = style.gridTemplateColumns;
      follower.style.columnGap = style.columnGap;
    };
    copy();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(copy);
    observer?.observe(leader);
    return () => observer?.disconnect();
  }, [scope, leaderSelector, followerSelector, active, key]);
}

/** The column heads (Bank): on the list's own tracks, the currency said once under `head_or_foreign`. */
export function BzHead({ box, sticky = false }: { box?: ReactNode; sticky?: boolean }) {
  const t = useT();
  const { look, baseCurrency } = useContext(BzContext);
  return (
    <div className={`bz-head${sticky ? ' bz-head--sticky' : ''}`} aria-hidden="true">
      {box !== undefined && <span className="bz-c bz-c--box">{box}</span>}
      <span className="bz-c bz-c--date">{t('lines.col.date')}</span>
      <span className="bz-c bz-c--party">{t('lines.col.party')}</span>
      <span className="bz-c bz-c--text">{t('lines.col.text')}</span>
      <span className="bz-c bz-c--books">{t('lines.col.books')}</span>
      <span className="bz-c bz-c--amount bz-c--amounthead">{look.currency === 'head_or_foreign' ? `${t('lines.col.amount')} ${baseCurrency}` : t('lines.col.amount')}</span>
      <BzReceiptHead />
    </div>
  );
}

/** D271: the receipt column's head, the paperclip with its word on hover; nothing while the list has no such column. */
export function BzReceiptHead() {
  const t = useT();
  const on = useContext(BzContext).receipt === true;
  if (!on) return null;
  const Clip = VOCABULARY.attach.glyph;
  return (
    <span className="bz-c bz-c--rc" data-receipt-head="">
      <Tooltip content={t('lines.receipt.head')}>
        <span className="bz-rc-head" role="img" aria-label={t('lines.receipt.head')} tabIndex={-1}>
          <Clip size={14} aria-hidden="true" />
        </span>
      </Tooltip>
    </span>
  );
}

export interface BzListProps extends Omit<BzGridProps, 'role'> {
  /** The column heads (Bank). */
  head?: { box?: ReactNode } | null;
  /** A sticky head (`bank.list_scroll = page`: the list scrolls with the page, its header stays). */
  stickyHead?: boolean;
}

/** A list of lines with its heads: the grid (Bank). */
export function BzList({ head = null, stickyHead = false, children, ...grid }: BzListProps) {
  return (
    <BzGrid {...grid}>
      {head !== null && <BzHead {...(grid.box === true ? { box: head.box ?? <span /> } : {})} sticky={stickyHead} />}
      {children}
    </BzGrid>
  );
}

// --- one line ---------------------------------------------------------------------------------------------

export interface BzLineProps {
  id: string;
  open: boolean;
  /** A click on the row's body (anything that is not a control) opens or closes it. */
  onToggle: () => void;
  /** "17.11." (`bzListDate`; the full date sits with the open line's facts). */
  date: string;
  party: string;
  /** In the status column before the date: a duplicate mark, nothing else (the changed-rule mark is `stale`). */
  partyMark?: ReactNode;
  /** After the counterparty: the missing-Beleg mark in warn ink (closed), nothing else. */
  hint?: ReactNode;
  /** Z7: the words of a rule changed since the Vorschlag; a glyph before the date or a word after the account. */
  stale?: string | null;
  text: string;
  books: BzBooks;
  amountMinor: number | null;
  currency: string;
  /** False only for a host that states the currency elsewhere. */
  showCurrency?: boolean;
  /** Money in carries the plus (a bank line); a posting's total carries none. */
  plus?: boolean;
  /** The pick box node (the list's `box` column), or nothing. */
  box?: ReactNode;
  /** The actions column: Ablehnen, the star, the commit, Mehr (the host's nodes). */
  acts: ReactNode;
  /**
   * D271: the receipt column's mark (`ReceiptMark`), drawn only while the list carries the column
   * (`bank.receipt_column`); a line with no mark keeps its empty cell so the columns line up.
   */
  receipt?: ReactNode;
  /** The open row line: the booking text's field and the rule dropdown, in the cells they replace. */
  textField?: ReactNode;
  ruleField?: ReactNode;
  /** The open line under the row. */
  facts?: ReactNode;
  /** `lines.rare_place = bottom_left`: the rare actions under the facts. */
  icons?: ReactNode;
  /** `lines.rare_place = actions_column` (Z2 B): the rare actions in the actions column, at the last leg. */
  rare?: ReactNode;
  legs?: ReactNode;
  /** Under the legs: a refusal, an editor the line cannot hold (Abgleichen with a difference, a rule's amounts). */
  below?: ReactNode;
  /** One state line under the row (a refusal), in the closed and the open line. */
  state?: ReactNode;
  busy?: boolean;
  current?: boolean;
  fresh?: boolean;
  /** The arrive and leave motion key, the tests' handle. */
  data?: Record<string, string | undefined>;
  /** The row's own toggle (a button, the row's keyboard handle): its ref, tab stop, focus and keys. */
  rowRef?: Ref<HTMLButtonElement>;
  rowTabIndex?: number;
  onRowFocus?: () => void;
  onRowKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  /** Files dropped on the row (a Beleg). */
  dropHandlers?: Record<string, unknown>;
  ariaLabel?: string;
  /** The id of words under the row that belong to it: read with the row's button. */
  describedBy?: string;
  openLabel?: string;
  /** A list item of a `BzGrid` (the default); a line hosted in another list (Pendenzen's own `li`) is none. */
  listItem?: boolean;
  /**
   * UI pilot (owner, 21.11.2026, round 3): the row never changes when it opens. Its cells stay as they were; the
   * booking text's field and the rule field move into the open area, one line above the booking.
   */
  stable?: boolean;
  /** With `stable` (`lines.details_place`): the facts on the left under date and counterparty, on the right, or on top. */
  detailsPlace?: 'left' | 'right' | 'top';
}

/**
 * Say each fact once (D215): the closed row's booking text without a leading "<counterparty>, " (or "Bank:
 * <counterparty>, "), since the counterparty stands in its own column. Only what the row SHOWS; the text a booking
 * posts stays what it is.
 */
export function textWithoutParty(text: string, party: string): string {
  const p = party.trim();
  if (p === '') return text;
  const lower = text.toLowerCase();
  for (const prefix of [`${p.toLowerCase()}, `, `bank: ${p.toLowerCase()}, `]) {
    if (lower.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}

/** Does `shown` already say `fact` (the bank's text the booking text field holds)? Case and spacing aside. */
export function alreadySays(shown: string, fact: string): boolean {
  const norm = (x: string) => x.toLowerCase().replace(/\s+/g, ' ').trim();
  const f = norm(fact);
  return f === '' || norm(shown).includes(f);
}

/** A click that lands on the row's body and not on a control inside it. */
function isBodyClick(e: MouseEvent<HTMLElement>): boolean {
  const target = e.target as HTMLElement;
  if (!e.currentTarget.contains(target)) return false;
  return target.closest('button, a, input, textarea, select, label, [role="combobox"], [role="option"], [role="menuitem"], [data-bz-control]') === null;
}

/** Z7 (`lines.stale_mark = glyph`): the changed-rule mark, its own glyph, its words on hover and to a reader. */
export function BzStaleMark({ words, clock = false }: { words: string; clock?: boolean }) {
  return (
    <Tooltip content={words} align="start">
      <span className={clock ? 'bz-stale bz-stale--clock' : 'bz-stale'} role="img" aria-label={words} tabIndex={-1} data-stale={clock ? 'clock' : ''}>
        {/* UI pilot, side-by-side round 1 (item 5): a clock on Pendenzen (the proposal is older than the rule). */}
        {clock ? <ClockGlyph size={16} /> : <StatusChangedGlyph size={16} />}
      </span>
    </Tooltip>
  );
}

export function BzLine({
  id,
  open,
  onToggle,
  date,
  party,
  partyMark,
  hint,
  stale = null,
  text,
  books,
  amountMinor,
  currency,
  showCurrency = true,
  plus = true,
  box,
  acts,
  receipt,
  textField,
  ruleField,
  facts,
  icons,
  rare,
  legs,
  below,
  state,
  busy = false,
  current = false,
  fresh = false,
  data = {},
  rowRef,
  rowTabIndex = 0,
  onRowFocus,
  onRowKeyDown,
  dropHandlers = {},
  ariaLabel,
  describedBy,
  openLabel,
  listItem = true,
  stable = false,
  detailsPlace = 'left',
}: BzLineProps) {
  const { look, baseCurrency, receipt: receiptColumn = false } = useContext(BzContext);
  const t = useT();
  const withBox = box !== undefined;
  const shownText = textWithoutParty(text, party);
  const staleGlyph = stale !== null && stale !== '' && look.stale === 'glyph';
  const staleWord = stale !== null && stale !== '' && look.stale === 'word';
  const codeShown = showCurrency && (look.currency === 'every_row' || currency !== baseCurrency);
  // UI pilot (`stable`): the row keeps its closed cells; both fields open above the booking.
  const withTextField = open && textField !== undefined && !stable;
  // Z2 `text_wide`: the rule leaves the row line for the legs' first line (only with the text field beside it).
  const wide = look.openFields === 'text_wide' && withTextField;
  const withRuleField = open && ruleField !== undefined && !wide && !stable;
  const ruleBelow = open && ruleField !== undefined && wide;
  const openFields = open && stable && (textField !== undefined || ruleField !== undefined);
  const hasStrip = open && (facts !== undefined || legs !== undefined || below !== undefined || icons !== undefined || rare !== undefined || ruleBelow || openFields);
  return (
    <div
      className={['bz', withBox ? 'bz--box' : '', open ? 'bz--open' : '', stable ? 'bz--stable' : '', current ? 'bz--current' : '', fresh ? 'bz--fresh' : ''].filter(Boolean).join(' ')}
      {...(listItem ? { role: 'listitem' } : {})}
      data-line={id}
      data-open={open ? 'true' : undefined}
      aria-busy={busy ? true : undefined}
      {...data}
    >
      {/* The row is no button itself (its cells hold controls, and a control never sits inside another); a
          click on its body toggles it, and its keyboard handle is this one toggle, the row's tab stop. */}
      <div
        className="bz-row"
        onClick={(e) => {
          if (isBodyClick(e)) onToggle();
        }}
        {...dropHandlers}
      >
        <button
          type="button"
          className="bz-toggle"
          ref={rowRef}
          tabIndex={rowTabIndex}
          aria-expanded={open}
          aria-label={ariaLabel ?? party}
          aria-describedby={describedBy}
          aria-current={current ? 'true' : undefined}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
          onFocus={onRowFocus}
          onKeyDown={onRowKeyDown}
        />
        {withBox && <span className="bz-c bz-c--box">{box}</span>}
        <span className="bz-c bz-c--date t-num">{date}</span>
        {/* Reading order is the date, then the counterparty (D215). The lead: on a desktop its two cells sit on the
            status and party tracks (the wrapper is no box); on a
            phone it is line 1's name with the status mark after it. */}
        <span className="bz-lead">
          <span className="bz-c bz-c--status">
            {partyMark}
            {staleGlyph && <BzStaleMark words={stale as string} clock={stable} />}
          </span>
          <span className="bz-c bz-c--party">
            <span className="bz-party" title={party}>
              {party}
            </span>
            {hint}
          </span>
        </span>
        {/* The meta: on a desktop the text and what it books on their own tracks; on a phone line 2, what Buchen
            books first, then the text, the text cut. Open, the two fields. */}
        <span className="bz-meta">
          {!withTextField && (
            <span className="bz-c bz-c--text bz-text" title={shownText}>
              {shownText}
            </span>
          )}
          {withTextField && wide && (
            <>
              {/* Z2 `lines.open_fields = text_wide`: the text field spans the text and account columns, so the whole
                  text fits; two unseen copies of the closed cells keep both columns exactly as wide as they were. */}
              <span className="bz-c bz-c--text bz-sizer-cell" aria-hidden="true">
                <span className="bz-sizer bz-text">{shownText}</span>
              </span>
              <span className="bz-c bz-c--books bz-sizer-cell" aria-hidden="true">
                <span className="bz-sizer">
                  <BooksCell books={books} staleWord={staleWord ? (stale as string) : null} sizer pilot={stable} />
                </span>
              </span>
              <span className="bz-c bz-c--textwide bz-c--field" data-bz-control="">
                <span className="bz-fieldbox">{textField}</span>
              </span>
            </>
          )}
          {withTextField && !wide && (
            <span className="bz-c bz-c--text bz-c--field" data-bz-control="">
              <span className="bz-sizer bz-text" aria-hidden="true">
                {shownText}
              </span>
              <span className="bz-fieldbox">{textField}</span>
            </span>
          )}
          {!(withTextField && wide) && (
            <span className={`bz-c bz-c--books${withRuleField ? ' bz-c--field' : ''}`} {...(withRuleField ? { 'data-bz-control': '' } : {})}>
              {withRuleField ? (
                <>
                  {/* Opening never moves a column (owner): the sizer is the closed cell itself, unseen, so the track
                      keeps exactly the width it had; the field takes that width and asks for nothing more. */}
                  <span className="bz-sizer" aria-hidden="true">
                    <BooksCell books={books} staleWord={staleWord ? (stale as string) : null} sizer pilot={stable} />
                  </span>
                  <span className="bz-fieldbox">{ruleField}</span>
                </>
              ) : (
                <BooksCell books={books} staleWord={staleWord ? (stale as string) : null} pilot={stable} />
              )}
            </span>
          )}
          {/* D271: the receipt column. Inside the meta, so a phone's line 2 reads what it books, the text, then the
              paperclip; on a desktop the meta is no box and the cell sits on the list's own `rc` track. */}
          {receiptColumn && (
            <span className="bz-c bz-c--rc" data-bz-control="">
              {receipt}
            </span>
          )}
        </span>
        <span className={`bz-c bz-c--cur${currency === baseCurrency ? ' bz-c--cur-base' : ''}`}>{amountMinor !== null && codeShown ? currency : null}</span>
        <span className="bz-c bz-c--amount">{amountMinor !== null && <BzAmount minor={amountMinor} currency={currency} showCurrency={false} plus={plus} />}</span>
        <span className="bz-c bz-c--acts" data-bz-control="">
          {acts}
        </span>
      </div>
      {state !== undefined && state !== null && <div className="bz-state">{state}</div>}
      {hasStrip && (
        <div
          className={['bz-strip motion-reveal--under', stable ? `bz-strip--${detailsPlace}` : ''].filter(Boolean).join(' ')}
          role="group"
          aria-label={openLabel}
          data-open-layout={stable ? look.openLayout : undefined}
        >
          <div className="bz-zl">
            {facts}
            {icons}
          </div>
          <div className="bz-zr">
            {openFields && (
              <div className="bz-ofields" data-bz-control="">
                {/* D261 (`two_rows`, the pick): each field under its head, as Soll and Haben below are. */}
                <span className="bz-ofields__text">
                  {look.openLayout === 'two_rows' && textField !== undefined && (
                    <span className="bz-ofields__h" aria-hidden="true">
                      {t('lines.text')}
                    </span>
                  )}
                  {textField}
                </span>
                <span className="bz-ofields__rule">
                  {look.openLayout === 'two_rows' && ruleField !== undefined && (
                    <span className="bz-ofields__h" aria-hidden="true">
                      {t('lines.rule.label')}
                    </span>
                  )}
                  {ruleField}
                </span>
              </div>
            )}
            {ruleBelow && (
              <div className="bz-rulerow" data-bz-control="">
                {ruleField}
              </div>
            )}
            {legs}
          </div>
          {rare !== undefined && rare !== null && <div className="bz-zrare">{rare}</div>}
          {below !== undefined && below !== null && <div className="bz-below">{below}</div>}
        </div>
      )}
    </div>
  );
}

// --- the rule dropdown ------------------------------------------------------------------------------------

export interface BzRuleOption {
  id: string;
  /** What it books ("Auf 6940 Bankspesen"), or the person's label (`bank.rule_name`). */
  name: string;
  /** What it matches ("Hausbank, Geld raus"). */
  match: string;
  disabled?: boolean;
}

export const RULE_NONE = 'rule:none';
export const RULE_NEW = 'rule:new';
/** UI pilot: the proposal as it came, when no rule made it (a payout's statement, the agent, an open invoice). */
export const RULE_SOURCE = 'rule:source';

export interface BzRuleSelectProps {
  party: string;
  rules: readonly BzRuleOption[];
  /** The rule this line books by, RULE_NONE, or RULE_NEW (marked to be saved when it books). */
  value: string;
  /** "Neue Regel aus dieser Zeile": offered (`dropdown` setting) and possible here; its second line. */
  newRule: { offered: boolean; hint: string; disabled?: boolean } | null;
  disabled?: boolean;
  onPick: (value: string) => void;
  /**
   * 20.12.2026: the rule this line was made by, when it is not among `rules` (a payout rule, a rule keyed otherwise,
   * one no longer live): it is listed and named, so the field never says "Keine Regel" while a rule applied.
   */
  applied?: BzRuleOption | null;
  /**
   * UI pilot, side-by-side round 1 (item 4): where the proposal comes from when no rule made it ("Auszahlung Zahlfix",
   * "Vorschlag des Agenten", "Rechnung R-2026-041"), first in the list with its glyph; `RULE_SOURCE` is its value.
   */
  source?: { kind: 'payout' | 'agent' | 'item'; label: string; hint?: string } | null;
}

/**
 * D215 point 2: the rule is a dropdown on every open line: the applied rule checked, the other rules of this
 * counterparty with what they match as their second line, Keine Regel, Neue Regel aus dieser Zeile. It opens
 * below its trigger and never covers the chosen option (the shared `Select`, D187).
 */
export function BzRuleSelect({ party, rules: given, value, newRule, disabled = false, onPick, source = null, applied = null }: BzRuleSelectProps) {
  const t = useT();
  const rules = applied !== null && !given.some((r) => r.id === applied.id) ? [...given, applied] : given;
  const groups: SelectGroup[] = [];
  if (source !== null) groups.push({ label: '', options: [{ value: RULE_SOURCE, label: source.label, ...(source.hint !== undefined ? { hint: source.hint } : {}) }] });
  if (rules.length > 0) {
    groups.push({
      label: party === '' ? t('lines.rule.groupPlain') : t('lines.rule.group', { party }),
      options: rules.map((r) => ({ value: `rule:${r.id}`, label: r.name, hint: r.match, ...(r.disabled === true ? { disabled: true } : {}) })),
    });
  }
  groups.push({
    label: '',
    options: [
      { value: RULE_NONE, label: t('lines.rule.none') },
      ...(newRule !== null && newRule.offered ? [{ value: RULE_NEW, label: t('lines.rule.new'), hint: newRule.hint, ...(newRule.disabled === true ? { disabled: true } : {}) }] : []),
    ],
  });
  const chosen = value.startsWith('rule:') && value !== RULE_NONE && value !== RULE_NEW ? rules.find((r) => `rule:${r.id}` === value) : undefined;
  const fromSource = source !== null && value === RULE_SOURCE;
  const display = chosen !== undefined ? chosen.name : value === RULE_NEW ? t('lines.rule.newShort') : fromSource ? source.label : t('lines.rule.none');
  return (
    <BzFieldTip content={t('lines.rule.label')}>
      {(onOpenChange) => (
        <span className="bz-rule" data-bz-control="">
          <Select
            ariaLabel={t('lines.rule.label')}
            value={value}
            groups={groups}
            displayLabel={display}
            leading={chosen !== undefined ? <StarGlyph size={16} fill="currentColor" /> : value === RULE_NEW ? <StarGlyph size={16} /> : fromSource ? <SourceGlyphOf source={source.kind} pilot /> : undefined}
            popMinWidth={320}
            disabled={disabled}
            onChange={onPick}
            onOpenChange={onOpenChange}
            className="bz-select"
          />
        </span>
      )}
    </BzFieldTip>
  );
}

/** A pointer that cannot hover (a phone, a tablet): a field's tooltip never shows there (D216 X2). */
function touchOnly(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: none)').matches;
}

/**
 * D216 X2: a field's words on hover and focus, never while its list is open (the bubble would cover the list) and
 * never on touch. The child gets the `onOpenChange` its `Select` reports to.
 */
export function BzFieldTip({ content, children }: { content: ReactNode; children: (onOpenChange: (open: boolean) => void) => ReactElement }) {
  const [listOpen, setListOpen] = useState(false);
  return (
    <Tooltip content={content} suppressed={listOpen || touchOnly()}>
      {children(setListOpen)}
    </Tooltip>
  );
}

// --- the legs ---------------------------------------------------------------------------------------------

/** One side of a leg: an account in words, or a field the person may change. */
export type BzSide = { kind: 'plain'; number: string; name: string; note?: string } | { kind: 'field'; node: ReactNode } | { kind: 'none' };

export interface BzLeg {
  key: string;
  debit: BzSide;
  credit: BzSide;
  /**
   * D216 Z2: the MWST field of an editable leg. It takes its own row under the leg, in the leg's field column,
   * showing the VAT account and rate ("1170 Vorsteuer 8.1 %"), its figure in Betrag (`vatAmount`). No MWST column.
   */
  vat?: ReactNode;
  /** The VAT row's figure (the derived VAT the engine composes for this leg), or nothing. */
  vatAmount?: ReactNode;
  /** The figure, or an amount field (a split position). */
  amount: ReactNode;
  /** A split position's "Position entfernen", in the leg's plus slot. */
  remove?: ReactNode;
  /** A derived VAT leg (plain, never a field). */
  derived?: boolean;
}

function Side({ side }: { side: BzSide }) {
  if (side.kind === 'field') return <span className="bz-k">{side.node}</span>;
  if (side.kind === 'none') return <span className="bz-plain">{'–'}</span>;
  return (
    <span className="bz-plain">
      {side.number !== '' && <span className="bz-no t-num">{side.number}</span>}
      {side.name}
      {side.note !== undefined && side.note !== '' && <span className="bz-dim"> {side.note}</span>}
    </span>
  );
}

export interface BzLegsProps {
  legs: readonly BzLeg[];
  /** The VAT rows of the editable legs (an editable booking); a read-only one shows none. */
  withVat?: boolean;
  /** A plus in a ring adds a leg (Aufteilen), or null. */
  onAdd?: (() => void) | null;
  /** D216: another proposal for the line (the agent's beside a rule's), one line at the head of the legs. Shows only. */
  alt?: ReactNode;
  addDisabled?: boolean;
  /** One line spanning the table (a match's "Abgeglichen mit ...", "Wird nicht gebucht"). */
  note?: ReactNode;
  /** Shown instead of the legs while they load or cannot be computed. */
  empty?: ReactNode;
  /** The side whose column holds the fields a person changes: every field there as wide as the widest, at least 16rem. */
  wide?: 'debit' | 'credit' | null;
}

/**
 * D216 Z2: the legs on ONE grid: Soll, Haben and Betrag, every field of the field side as wide as the widest (at
 * least 16rem), a slot for the plus on every leg, one edge for the other side. Each editable leg's MWST is its own
 * row under it. On a phone the field side and Betrag only; the bank side is said once in the facts.
 */
export function BzLegs({ legs, withVat = true, onAdd = null, addDisabled = false, note, empty, wide = null, alt = null }: BzLegsProps) {
  const t = useT();
  type Row = { key: string; debit: ReactNode; credit: ReactNode; slot: ReactNode; amount: ReactNode; derived: boolean; vat: boolean };
  const rows: Row[] = [];
  for (const leg of legs) {
    rows.push({ key: leg.key, debit: <Side side={leg.debit} />, credit: <Side side={leg.credit} />, slot: leg.remove ?? null, amount: leg.amount, derived: leg.derived === true, vat: false });
    if (withVat && leg.vat !== undefined && leg.vat !== null) {
      const onDebit = wide !== 'credit';
      rows.push({ key: `${leg.key}-vat`, debit: onDebit ? leg.vat : null, credit: onDebit ? null : leg.vat, slot: null, amount: leg.vatAmount ?? null, derived: false, vat: true });
    }
  }
  // The plus sits in the slot of the last row whose slot is free; a split whose last row removes gets a row of its own.
  const plus =
    onAdd !== null ? (
      <IconButton icon="add" small name={t('lines.legs.add')} context={t('lines.legs.addContext')} aria-disabled={addDisabled ? true : undefined} onClick={() => !addDisabled && onAdd()} />
    ) : null;
  const last = rows[rows.length - 1];
  const plusInRow = plus !== null && last !== undefined && last.slot === null;
  if (plusInRow && last !== undefined) last.slot = <span className="bz-legadd">{plus}</span>;
  const other = wide === 'debit' ? 'credit' : wide === 'credit' ? 'debit' : null;
  const cellCls = (side: 'debit' | 'credit') => ['bz-lc', `bz-lc--${side}`, other === side ? 'bz-lc--other' : ''].filter(Boolean).join(' ');
  // Every row fills the grid's four columns in their own order (the plus slot sits after the field side), so a cell
  // never auto-places onto the next line (the judge: Betrag, MWST and the plus had each fallen a line).
  const order: ('debit' | 'credit' | 'slot' | 'num')[] = wide === 'debit' ? ['debit', 'slot', 'credit', 'num'] : ['debit', 'credit', 'slot', 'num'];
  const cell = (row: Row, k: 'debit' | 'credit' | 'slot' | 'num') =>
    k === 'debit' ? (
      <span key={k} role="cell" className={cellCls('debit')}>
        {row.debit}
      </span>
    ) : k === 'credit' ? (
      <span key={k} role="cell" className={cellCls('credit')}>
        {row.credit}
      </span>
    ) : k === 'slot' ? (
      <span key={k} role="cell" className="bz-lc bz-lc--slot">
        {row.slot}
      </span>
    ) : (
      <span key={k} role="cell" className="bz-lc bz-lc--num">
        {row.amount}
      </span>
    );
  const headCell = (k: 'debit' | 'credit' | 'slot' | 'num') =>
    k === 'debit' ? (
      <span key={k} className={`bz-lh ${cellCls('debit')}`} role="columnheader">
        {t('lines.legs.debit')}
      </span>
    ) : k === 'credit' ? (
      <span key={k} className={`bz-lh ${cellCls('credit')}`} role="columnheader">
        {t('lines.legs.credit')}
      </span>
    ) : k === 'slot' ? (
      <span key={k} className="bz-lh bz-lc--slot" aria-hidden="true" />
    ) : (
      <span key={k} className="bz-lh bz-lc--num" role="columnheader">
        {t('lines.legs.amount')}
      </span>
    );
  return (
    <div className="bz-legs-wrap">
      <div className={['bz-legs', wide !== null ? `bz-legs--wide-${wide}` : 'bz-legs--plain'].join(' ')} role="table" aria-label={t('lines.legs.label')}>
        <div className="bz-leg bz-leg--head" role="row">
          {order.map(headCell)}
        </div>
        {/* D216 (`bank.proposal_precedence = show_both`): the other proposal for the line, named at the head. */}
        {alt !== null && (
          <div className="bz-legs__alt" role="row" data-alt="">
            <span role="cell">{alt}</span>
          </div>
        )}
        {note !== undefined && note !== null && (
          <div className="bz-legs__note" role="row">
            <span role="cell">{note}</span>
          </div>
        )}
        {legs.length === 0 && empty !== undefined && (
          <div className="bz-legs__note" role="row">
            <span role="cell">{empty}</span>
          </div>
        )}
        {rows.map((row) => (
          <div key={row.key} className={['bz-leg', row.derived ? 'bz-leg--derived' : '', row.vat ? 'bz-leg--vat' : ''].filter(Boolean).join(' ')} role="row">
            {order.map((k) => cell(row, k))}
          </div>
        ))}
        {plus !== null && !plusInRow && (
          <div className="bz-leg bz-leg--add" role="row">
            <span role="cell" className="bz-lc bz-lc--slot">
              <span className="bz-legadd">{plus}</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/** A leg's figure, without the currency (the row says it). */
export function bzFigure(minor: number, currency: string): string {
  return formatMoney(Math.abs(minor), currency).slice(currency.length + 1);
}

// --- the facts --------------------------------------------------------------------------------------------

export interface BzFactsProps {
  /** The bank's own text, only when it says more than the booking text. */
  bankText?: string | null;
  valuta?: string | null;
  /** "USD 24.00 zu 0.8904". */
  fx?: string | null;
  reference?: string | null;
  beleg?: { name: string; onOpen: () => void } | null;
  /** More facts the host knows (a payout's composition, a duplicate check), plain. */
  extra?: ReactNode;
  /** D216 Z4: the bank side in words ("1020 Bankkonto"): on a phone the legs drop it, so the facts say it once. */
  against?: string | null;
  /** UI pilot: the counterparty's IBAN, when the bank stated one. */
  iban?: string | null;
  /** UI pilot: the bank's text as the bank sent it (small type). */
  rawText?: boolean;
}

export function BzFacts({ bankText, valuta, fx, reference, beleg, extra, against = null, iban = null, rawText = false }: BzFactsProps) {
  const t = useT();
  return (
    <div className="bz-facts">
      {against !== null && against !== '' && <span className="bz-fact bz-fact--phone">{t('lines.facts.against', { account: against })}</span>}
      {bankText !== undefined && bankText !== null && bankText !== '' && <span className={rawText ? 'bz-fact bz-fact--raw' : 'bz-fact'}>{bankText}</span>}
      {valuta !== undefined && valuta !== null && (
        <span className="bz-fact">
          {t('lines.facts.valuta')} <b className="t-num">{valuta}</b>
        </span>
      )}
      {fx !== undefined && fx !== null && fx !== '' && <span className="bz-fact t-num">{fx}</span>}
      {iban !== null && iban !== '' && (
        <span className="bz-fact">
          {t('lines.facts.iban')} <b className="t-num">{iban}</b>
        </span>
      )}
      {reference !== undefined && reference !== null && reference !== '' && (
        <span>
          <Tooltip content={t('lines.facts.copyRef')}>
            <span className="bz-qv-wrap">
              <CopyButton value={reference} idleText={reference} label={t('lines.facts.copyRefLabel', { ref: reference })} className="bz-qv t-num" trailing={<CopyGlyph size={12} className="bz-qv__glyph" aria-hidden="true" />} />
            </span>
          </Tooltip>
        </span>
      )}
      {beleg !== undefined && beleg !== null && (
        <span>
          <Tooltip content={t('lines.facts.openBeleg')}>
            <button type="button" className="bz-qv" onClick={beleg.onOpen}>
              {beleg.name}
            </button>
          </Tooltip>
        </span>
      )}
      {extra}
    </div>
  );
}

// --- the rare actions -------------------------------------------------------------------------------------

export interface BzRareAction {
  /**
   * `reject`: Ablehnen, in the ⋯ menu on a phone (Z3 B keeps only ✓ and ⋯ on line 2). `star`: Freigeben und als Regel
   * speichern, in Mehr on the Übersicht card (D261 fix 3); it has no icon here, so it lives in Mehr alone.
   */
  key: 'attach' | 'link' | 'ignore' | 'split' | 'agent' | 'rule' | 'reject' | 'star';
  /** The words on hover and in the menu. */
  label: string;
  /** The second line of the tooltip (the line it acts on). */
  context?: string;
  onSelect: () => void;
  warn?: boolean;
  on?: boolean;
  disabled?: boolean;
}

/** The glyph of each rare action (the vocabulary only); Agent fragen has none and lives in Mehr. */
const RARE_ICON: Partial<Record<BzRareAction['key'], 'attach' | 'link' | 'hide' | 'split' | 'rule'>> = {
  attach: 'attach',
  link: 'link',
  // D216 Z2 (the judge): the eye-off of the preview, never the cross that reads as close or delete.
  ignore: 'hide',
  split: 'split',
  rule: 'rule',
};

/**
 * D215 point 4 (`lines.rare_actions`): the rare actions of an open line as vocabulary icons under the facts,
 * their words on hover and focus (`icons`), or nothing here when they all live in the row's Mehr (`menu`).
 */
export function BzRareIcons({ mode, actions, agentIcon = false }: { mode: 'icons' | 'menu'; actions: readonly BzRareAction[]; agentIcon?: boolean }) {
  if (mode === 'menu') return null;
  // UI pilot: Agent fragen as its speech bubble among the icons (Pendenzen's details); elsewhere it lives in Mehr.
  const iconOf = (key: BzRareAction['key']) => (agentIcon && key === 'agent' ? 'comment' : RARE_ICON[key]);
  const shown = actions.filter((a) => iconOf(a.key) !== undefined);
  if (shown.length === 0) return null;
  return (
    <div className="bz-icons">
      {shown.map((a) => (
        <IconButton
          key={a.key}
          icon={iconOf(a.key) as 'attach'}
          small
          name={a.label}
          context={a.context ?? ''}
          className={['bz-ib', a.warn === true ? 'bz-ib--warn' : '', a.on === true ? 'bz-ib--on' : ''].filter(Boolean).join(' ')}
          aria-disabled={a.disabled === true ? true : undefined}
          aria-pressed={a.on === true ? true : undefined}
          onClick={() => {
            if (a.disabled !== true) a.onSelect();
          }}
        />
      ))}
    </div>
  );
}

/**
 * The row's Mehr: on a closed row or under `menu`, every rare action with its words; on an open row under `icons`,
 * only what has no icon (Agent fragen).
 */
export function BzMoreMenu({ label, open, mode, actions, disabled = false, always = false }: { label: string; open: boolean; mode: 'icons' | 'menu'; actions: readonly BzRareAction[]; disabled?: boolean; always?: boolean }) {
  const t = useT();
  // UI pilot (`always`): the row never changes when it opens, so Mehr keeps every rare action open or closed.
  const all = always || mode === 'menu' || !open;
  const items: OverflowMenuItem[] = actions
    .filter((a) => all || RARE_ICON[a.key] === undefined)
    .map((a) => ({ key: a.key, label: a.label, onSelect: a.onSelect, ...(a.disabled === true ? { disabled: true } : {}) }));
  if (items.length === 0) return <span className="bz-acts__slot" aria-hidden="true" />;
  return <OverflowMenu quiet icon="more" className="bz-more" label={label} tooltip={t('lines.act.moreTip')} items={items} disabled={disabled} />;
}
