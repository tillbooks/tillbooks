/**
 * A42 and D203, THE SETTLEMENT EVENTS of a period (`settlement_review`, the real import rolled back): the «Abrechnungen»
 * card of the Umsatz board, and the rows still to book behind the figure «Zu buchen».
 *
 * A row opens to how it is derived. Ignorieren and Einbeziehen act at once, no reason asked (D203 point 5: the change
 * log keeps who and when); an ignored row is struck through and stays. The two checks and Buchen stand in the head.
 * Buchen books every waiting event of the review, whatever a filter shows, so it says how many beside itself.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useI18n, formatMoney, formatDate } from '../../i18n';
import { amountIn } from './boardModel';
import { useBookCurrency } from './bookCurrency';
import { bookDayOf } from '../../lib/bookDay';
import { entryHref } from '../../lib/addresses';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { IconButton } from '../../components/IconButton';
import { useBackHere } from '../../components/SurfaceHeader';
import { Tooltip } from '../../components/Tooltip';
import { StatusDangerGlyph, StatusInactiveGlyph, StatusPendingGlyph, StatusSuccessGlyph, StatusWarnGlyph, TagGlyph } from '../../components/icons';
import { BookingsHead } from './Bookings';
import type { DayView } from './TableIntake';
import type { ToBook } from './figureWords';

/** One row of `settlement_review` (the engine's `ReviewRow`). */
export interface ReviewRow {
  /** The row's identity, unique by construction; an event without an id has an empty `eventId`. */
  rowKey?: string;
  eventId: string;
  kind: string;
  day: string;
  outsidePeriod: boolean;
  amountMinor: number;
  netMinor: number;
  vatMinor: number | null;
  counterparty: { email: string | null; name: string | null; masked: boolean; document: string | null; chargeId: string | null };
  test: boolean;
  included: boolean;
  inclusion: { state: 'ignored' | 'included'; source: string; reason: string | null; actor: string | null; at: string | null };
  status: 'booked' | 'to_book' | 'skipped' | 'refused';
  reason: string | null;
  code: string | null;
  sentence: string | null;
  entryId: string | null;
  vatPostedMinor: number;
  toggleable: boolean;
  includeVia: 'inclusion' | 'not_test';
  derivation: Derivation | null;
  /** What the producer states now could not be read: never booked from this document (one row per event). */
  unreadable?: boolean;
}

/** How the producer derived an event (the engine's `SettlementDerivation`); display only. */
export interface Derivation {
  derivedFrom: string | null;
  sellerRole: string | null;
  vatRule: string | null;
  vatRatePercent: string | null;
  platformFee: { bp: number | null; amountMinor: number | null; waived: boolean | null; waiverReason: string | null };
  processingFeeMinor: number | null;
  processingFeeSource: string | null;
  payoutNetMinor: number | null;
  coachPayoutExpectedMinor: number | null;
  selfBill: { number: string | null; amountMinor: number | null; hasVat: boolean | null };
  coachTransferMinor: number | null;
  coachPayoutAdjustmentMinor: number | null;
  coachVatRegistered: boolean | null;
  ids: { bookingId: string | null; sessionId: string | null; liveSessionId: string | null; paymentIntentId: string | null; chargeId: string | null; transferId: string | null; payoutId: string | null };
  stated: { ok: boolean | null; diffMinor: number | null };
  till: boolean | null;
  ok: boolean | null;
  refsTrimmed: boolean;
}

/** One payout of check (a), as this screen reads it. */
export interface PayoutLine {
  eventId: string;
  day: string;
  basis: string;
  restMinor: number | null;
  testRestMinor: number;
  skippedRestMinor: number;
  openingRestMinor?: number;
  unexplainedMinor: number | null;
}

type CheckState = 'ok' | 'differs' | 'unknown';

/** One period of `settlement_periods`: whether TILL observed events there and whether any waits. */
export interface SettlementPeriod {
  from: string;
  to: string;
  state: 'to_book' | 'waits_payout' | 'booked' | 'empty';
  booked: number;
  waiting: number;
  observed: number;
}

/** The engine's `settlement_review` answer, as this screen reads it. */
export interface Review {
  /** `none`: no file and no source saved, a calm start (D203 point 3). */
  mode: 'file' | 'feed' | 'none';
  system: string;
  processor: string;
  period: { from: string; to: string; unit: string };
  /** The book's own currency and the day its business year starts. */
  currency?: string;
  yearStart?: string;
  reviewSha256: string;
  rows: ReviewRow[];
  toBook: number;
  totals: {
    turnoverNetMinor: number;
    outputVat: { amountMinor: number; formLines: string[] };
    inputVat: { amountMinor: number; formLines: string[] };
    ignored: { events: number; vatMinor: number };
    test: { events: number; vatMinor: number };
    notBooked: { events: number; vatMinor: number };
  };
  checks: {
    payouts: { state: CheckState; payouts: PayoutLine[] };
    vat: { state: CheckState; statedMinor: number; bookedMinor: number; differing: string[] };
  };
  warnings: string[];
}

/** D206: the whole-day codes a review row can carry, worded by this screen (`umsatz.dayCode.<code>`). */
const DAY_CODES = ['day_differs', 'day_not_over', 'edge_day_excluded', 'edge_day_unconfirmed'] as const;

/**
 * What Buchen would add, from ONE row set (critic r1 F2): every row the dry run books (`to_book`), the ones a
 * producer dated outside the period included, because Buchen books them too. The count, the turnover (sales and
 * refunds) and the VAT all come from that set; `outside` names how many of them fall outside the period.
 */
export function toBookOf(review: Review | null): ToBook | null {
  if (review === null) return null;
  const rows = review.rows.filter((r) => r.status === 'to_book');
  const turnover = rows.filter((r) => r.kind === 'sale' || r.kind === 'refund');
  return {
    count: rows.length,
    netMinor: turnover.reduce((s, r) => s + r.netMinor, 0),
    vatMinor: turnover.reduce((s, r) => s + (r.vatMinor ?? 0), 0),
    outside: rows.filter((r) => r.outsidePeriod).length,
    sales: rows.length > 0 && rows.every((r) => r.kind === 'sale'),
  };
}

/** D206: one line per day the whole-day table left out of the document, with both sides where they differ. */
export function DayLines({ days }: { days: DayView[] }) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  const shown = days.filter((d) => d.status !== 'new' && d.status !== 'passed' && d.status !== 'edge_unconfirmed' && d.status !== 'edge_excluded');
  if (shown.length === 0) return null;
  return (
    <ul className="umsatz-days" aria-label={t('umsatz.days.label')}>
      {shown.map((d) => {
        const Glyph = d.status === 'in_books' ? StatusSuccessGlyph : d.status === 'differs' ? StatusDangerGlyph : StatusInactiveGlyph;
        const text = t(`umsatz.days.${d.status}`, {
          day: formatDate(d.day),
          booked: formatMoney(d.books?.amountMinor ?? 0, cur),
          file: formatMoney(d.file.amountMinor, cur),
        });
        return (
          <li key={d.day}>
            <Glyph size={16} /> {text}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * D206: a day of a whole-day file the import holds back until the person answers: the first or last day (is it
 * complete?) or a day next to a booked day sharing an amount (is it its own row?, critic r4 H-1).
 */
export function EdgeDays({
  days,
  confirmed,
  near = [],
  onConfirm,
  onUndo,
}: {
  days: string[];
  confirmed: string[];
  /** Critic r2 M-A: the door's days, so an edge next to a held day names the amounts it shares with it. */
  near?: DayView[];
  onConfirm: (day: string) => void;
  onUndo: (day: string) => void;
}) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  const askText = (day: string): string => {
    const n = near.find((d) => d.day === day)?.nearHeld;
    if (n === undefined) return t('umsatz.edge.ask', { day: formatDate(day) });
    return t('umsatz.edge.near', { day: formatDate(day), amounts: n.amountsMinor.map((a) => formatMoney(a, cur)).join(', '), neighbour: formatDate(n.day) });
  };
  const asked = days.filter((d) => !confirmed.includes(d));
  if (asked.length === 0 && confirmed.length === 0) return null;
  return (
    <ul className="umsatz-days" aria-label={t('umsatz.edge.label')}>
      {asked.map((day) => (
        <li key={day}>
          <StatusWarnGlyph size={16} /> {askText(day)}
          <IconButton icon="approve" small name={t('umsatz.edge.confirm', { day: formatDate(day) })} context={t('umsatz.edge.context')} onClick={() => onConfirm(day)} />
        </li>
      ))}
      {/* Critic r1 L3: a confirmed edge day stays visible, with its undo, until Buchen. */}
      {confirmed.map((day) => (
        <li key={`c-${day}`}>
          <StatusSuccessGlyph size={16} /> {t('umsatz.edge.confirmed', { day: formatDate(day) })}
          <IconButton icon="restore" small name={t('umsatz.edge.undo', { day: formatDate(day) })} context={t('umsatz.edge.context')} onClick={() => onUndo(day)} />
        </li>
      ))}
    </ul>
  );
}

/**
 * The words of check (a): its state, then every payout the books do not explain (its rest) and every payout its
 * stated members leave a gap in (the gap), and, only beside a gap, the producer's warnings as its stated causes
 * (owner 13.11.2026: never silently passed or failed).
 */
export function payoutLines(t: (key: string, vars?: Record<string, string | number>) => string, review: Review, cur: string): string[] {
  const lines = [t(`umsatz.check.payouts.${review.checks.payouts.state}`)];
  for (const p of review.checks.payouts.payouts) {
    const day = formatDate(p.day);
    if (p.restMinor !== null && p.restMinor !== 0) lines.push(t('umsatz.check.payouts.rest', { day, amount: formatMoney(p.restMinor, cur) }));
    // What the engine set apart is never silent (code critic r4 M1): the clearing account keeps it.
    if (p.testRestMinor !== 0) lines.push(t('umsatz.check.payouts.test', { day, amount: formatMoney(p.testRestMinor, cur) }));
    if (p.skippedRestMinor !== 0) lines.push(t('umsatz.check.payouts.skipped', { day, amount: formatMoney(p.skippedRestMinor, cur) }));
    if ((p.openingRestMinor ?? 0) !== 0) lines.push(t('umsatz.check.payouts.opening', { day, amount: formatMoney(p.openingRestMinor ?? 0, cur) }));
  }
  const gaps = review.checks.payouts.payouts.filter((p) => p.unexplainedMinor !== null && p.unexplainedMinor !== 0);
  for (const p of gaps) lines.push(t('umsatz.check.payouts.gap', { day: formatDate(p.day), amount: formatMoney(p.unexplainedMinor ?? 0, cur) }));
  if (gaps.length > 0) for (const w of review.warnings ?? []) lines.push(w);
  return lines;
}

/** One check that is not simply fine: what is wrong, in few words, and every line of it on hover. */
function Check({ words, state, lines }: { words: string; state: CheckState; lines: string[] }) {
  const Glyph = state === 'differs' ? StatusDangerGlyph : StatusWarnGlyph;
  return (
    <Tooltip
      content={
        <span className="umsatz-lines">
          {lines.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </span>
      }
    >
      <span className={`umsatz-check umsatz-check--${state}`} role="img" tabIndex={0} aria-label={`${words}: ${lines.join('. ')}`}>
        <Glyph size={16} /> {words}
      </span>
    </Tooltip>
  );
}

/** Who paid, in the words the list shows and sorts by. */
function payerOf(t: (key: string) => string, row: ReviewRow, processor: string): { first: string; second: string | null } {
  const who = row.counterparty;
  if (who.masked) return { first: t('umsatz.masked'), second: null };
  // A fee or a payout has no payer: it is the provider's own.
  const nobody = row.kind === 'sale' || row.kind === 'refund' || processor === '' ? t('umsatz.board.nobody') : processor;
  const first = who.name ?? who.email ?? who.document ?? nobody;
  return { first, second: who.email !== null && who.email !== first ? who.email : null };
}

/** The events in the shared table (D311): it sorts, filters and takes its widths; a row opens to its derivation. */
export function EventTable({ rows: given, processor, caption, width, cap, waiting = false, onToggle, sameAsBooked, sameIdOther }: {
  rows: readonly ReviewRow[];
  /** Who the fees and payouts are with. */
  processor: string;
  caption: string;
  width: number;
  /** How many rows show before «Alle zeigen». */
  cap: number;
  /** The list of what waits: its title says the status of every row, so no column repeats it. */
  waiting?: boolean;
  onToggle: (row: ReviewRow) => void;
  /** A43: the ids already booked with the same figures. */
  sameAsBooked: ReadonlySet<string>;
  /** A43: the ids booked with other figures (the import refuses them event_amended). */
  sameIdOther: ReadonlySet<string>;
}) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  const back = useBackHere(t('umsatz.title'));
  const [all, setAll] = useState(false);
  const narrow = width < 620;
  // Newest first, as the head's arrow says.
  const rows = useMemo(() => [...given].sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0)), [given]);
  const keyOf = useMemo(() => new Map(rows.map((row, i) => [row, row.rowKey ?? `${row.eventId}:${i}`])), [rows]);
  const money = (minor: number) => ({ minor, currency: cur });
  const statusOf = (row: ReviewRow) => (row.status === 'to_book' ? t('umsatz.figures.toBook') : t(`umsatz.status.${row.status}`));
  const heads = useMemo<HeaderColumn<ReviewRow>[]>(
    () => {
      const list: HeaderColumn<ReviewRow>[] = [
        { key: 'day', label: t('umsatz.col.day'), kind: 'date', value: (r) => r.day },
        { key: 'kind', label: t('umsatz.col.kind'), kind: 'category', value: (r) => t(`umsatz.kind.${r.kind}`) },
        { key: 'who', label: t('umsatz.col.who'), kind: 'text', value: (r) => [payerOf(t, r, processor).first, payerOf(t, r, processor).second ?? ''] },
        { key: 'vat', label: `${t('umsatz.col.vat')} ${cur}`, kind: 'amount', align: 'end', value: (r) => (r.vatMinor === null ? null : money(r.vatMinor)) },
        { key: 'amount', label: `${t('umsatz.board.gross')} ${cur}`, kind: 'amount', align: 'end', value: (r) => money(r.amountMinor) },
        { key: 'status', label: t('umsatz.col.status'), kind: 'category', value: statusOf },
      ];
      return list.filter((h) => !waiting || h.key !== 'status');
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, processor, waiting],
  );
  const chosen = useColumnChoice({
    id: waiting ? 'umsatz.waiting' : 'umsatz.events',
    name: t(waiting ? 'umsatz.figures.toBook' : 'umsatz.events'),
    columns: heads,
    // A row is taken in or left out with one click: its amount and what is wrong with it stay beside that.
    rowNames: ['who', 'amount', 'status'],
    off: narrow,
    listed: rows.length > 0,
  });
  const { rows: sorted, view } = useHeaderFilter(rows, chosen.of(heads), { id: waiting ? 'umsatz.waiting' : 'umsatz.events', clears: chosen.has, remember: !waiting, defaultSort: { key: 'day', dir: 'desc' } });
  const act = (row: ReviewRow) =>
    !row.toggleable ? null : narrow ? (
      // No pointer to ask what a sign means: the word itself.
      <button type="button" className="btn btn--secondary btn--sm" onClick={() => onToggle(row)}>
        {t(row.included ? 'umsatz.ignore' : 'umsatz.include')}
      </button>
    ) : row.included ? (
      <IconButton icon="ignore" small context={inclusionWho(t, row)} onClick={() => onToggle(row)} />
    ) : (
      <IconButton icon="restore" small name={t('umsatz.include')} context={inclusionWho(t, row)} onClick={() => onToggle(row)} />
    );
  const state = (row: ReviewRow) => <EventStatus row={row} sameAsBooked={sameAsBooked.has(row.eventId)} sameIdOther={sameIdOther.has(row.eventId)} />;
  const columns: (DataTableColumn<ReviewRow> & { wide?: true })[] = [
    {
      key: 'day',
      header: t('umsatz.col.day'),
      rowHeader: false,
      render: (row) =>
        row.outsidePeriod ? (
          <Tooltip content={t('umsatz.outsidePeriod')}>
            <span role="img" tabIndex={0} aria-label={`${formatDate(row.day)}, ${t('umsatz.outsidePeriod')}`}>
              {formatDate(row.day)}
            </span>
          </Tooltip>
        ) : (
          formatDate(row.day)
        ),
    },
    {
      key: 'kind',
      header: t('umsatz.col.kind'),
      wide: true,
      render: (row) => (
        <span className="umsatz-kind">
          {t(`umsatz.kind.${row.kind}`)}
          {row.test ? (
            <Tooltip content={t('umsatz.test')}>
              <span role="img" tabIndex={0} aria-label={t('umsatz.test')} className="umsatz-test">
                <TagGlyph size={14} />
              </span>
            </Tooltip>
          ) : null}
        </span>
      ),
    },
    {
      key: 'who',
      header: t('umsatz.col.who'),
      rowHeader: true,
      fill: '10ch',
      render: (row) => {
        const { first } = payerOf(t, row, processor);
        return (
          <span className={narrow ? 'umsatz-name' : 'umsatz-cut'} title={first} data-event={row.eventId !== '' ? row.eventId : row.rowKey}>
            {first}
          </span>
        );
      },
    },
    { key: 'vat', header: `${t('umsatz.col.vat')} ${cur}`, numeric: true, wide: true, render: (row) => (row.vatMinor === null ? '' : amountIn(row.vatMinor)) },
    { key: 'amount', header: `${t('umsatz.board.gross')} ${cur}`, numeric: true, render: (row) => amountIn(row.amountMinor) },
    { key: 'status', header: t('umsatz.col.status'), wide: true, render: state },
    { key: 'include', header: t('umsatz.col.include'), headerHidden: true, wide: true, render: act },
  ];
  return (
    <div className="umsatz-list">
      <DataTable
        columns={chosen.of(columns.filter((c) => (!narrow || c.wide === undefined) && (!waiting || c.key !== 'status'))).map(({ wide: _w, ...c }) => ({ ...c, sortable: c.key !== 'include' }))}
        rows={all ? sorted : sorted.slice(0, cap)}
        headerFilter={view}
        rowKey={(row) => keyOf.get(row) ?? row.eventId}
        rowClassName={(row) => ['umsatz-row', row.included ? '' : 'umsatz-row--ignored', row.outsidePeriod ? 'umsatz-row--outside' : ''].filter(Boolean).join(' ')}
        caption={caption}
        tableId={`umsatz.${waiting ? 'waiting' : 'events'}${narrow ? '.narrow' : ''}`}
        expand={{
          label: (row) => `${formatDate(row.day)}, ${payerOf(t, row, processor).first}`,
          render: (row) => (
            <div className="umsatz-derivation">
              {narrow && !waiting ? (
                <span className="umsatz-er__acts">
                  {state(row)}
                </span>
              ) : null}
              {row.status === 'refused' ? <p className="umsatz-derivation__why">{whyOf(t, row) ?? t('umsatz.status.refused')}</p> : null}
              <DerivationList row={row} vatShown={!narrow} />
              {/* Read first, then decide. */}
              {narrow ? act(row) : null}
              {row.entryId === null ? null : (
                <Link className="umsatz-derivation__entry" to={entryHref(row.entryId)} state={back}>
                  {t('umsatz.board.openEntry')}
                </Link>
              )}
            </div>
          ),
        }}
      />
      {!all && sorted.length > cap ? (
        <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={() => setAll(true)}>
          {t('umsatz.board.showAll', { count: sorted.length })}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The two checks of the period: whether the books explain every payout, and whether the VAT is in them. What is fine
 * says nothing; what the engine set apart or could not check stands there with its words.
 */
export function Checks({ review }: { review: Review }) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  const { payouts, vat } = review.checks;
  const lines = payoutLines(t, review, cur);
  const open = payouts.payouts.filter((p) => (p.restMinor ?? 0) !== 0 || (p.unexplainedMinor ?? 0) !== 0).length;
  // Only the payouts the words are about: those with a part no event explains, or those the import set something apart in.
  const unchecked = payouts.payouts.filter((p) => p.basis !== 'refs').length;
  const noted = payouts.payouts.filter((p) => p.testRestMinor !== 0 || p.skippedRestMinor !== 0 || (p.openingRestMinor ?? 0) !== 0).length;
  const count = Math.max(1, payouts.state === 'differs' ? open : payouts.state === 'unknown' ? unchecked : noted);
  const words = payouts.state === 'differs' ? 'open' : payouts.state === 'unknown' ? 'unchecked' : 'note';
  return (
    <>
      {(payouts.state === 'ok' && lines.length === 1) || (payouts.state === 'unknown' && payouts.payouts.length === 0) ? null : (
        <Check words={t(`umsatz.check.payouts.${words}.${count === 1 ? 'one' : 'other'}`, { count })} state={payouts.state} lines={lines} />
      )}
      {vat.state !== 'differs' ? null : <Check words={t('umsatz.check.vat.wrong', { count: vat.differing.length })} state="differs" lines={[t('umsatz.check.vat.differs', { count: vat.differing.length })]} />}
    </>
  );
}

/** Buchen, with what it books beside it: every waiting event of the review, the ones dated outside the period too. */
export function BookNow({ toBook, busy, onBook, words = true }: { toBook: ToBook; busy: boolean; onBook: () => void; words?: boolean }) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  return (
    <span className="umsatz-book">
      {words ? <span className="num umsatz-dim">{t(`umsatz.bookBar.${toBook.sales ? 'sales' : 'events'}.${toBook.count === 1 ? 'one' : 'other'}`, { count: toBook.count, net: formatMoney(toBook.netMinor, cur), vat: formatMoney(toBook.vatMinor, cur) })}</span> : null}
      {toBook.outside > 0 ? (
        <Tooltip content={t('umsatz.outsidePeriod')}>
          <span className="umsatz-dim" tabIndex={0} role="img" aria-label={`${t('umsatz.bookBarOutside', { count: toBook.outside })}: ${t('umsatz.outsidePeriod')}`}>
            {t('umsatz.bookBarOutside', { count: toBook.outside })}
          </span>
        </Tooltip>
      ) : null}
      <button type="button" className="btn btn--primary btn--sm" disabled={busy} onClick={onBook}>
        {busy ? t('umsatz.booking') : t('umsatz.book')}
      </button>
    </span>
  );
}

/** The rows still to book, below the figure that counts them. */
export function ToBookPanel({ review, toBook, answered, onAnswered, busy, onBook, onClose, onShown, table }: { review: Review; toBook: ToBook; answered: { key: string; name: string; n: { events: number; amountMinor: number } }[]; onAnswered: (key: string) => void; busy: boolean; onBook: () => void; onClose: () => void; onShown: (open: boolean) => void; table: (rows: ReviewRow[]) => ReactNode }) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  // One Buchen on the page: while this list stands open, the card «Abrechnungen» leaves it to it.
  useEffect(() => {
    onShown(true);
    return () => onShown(false);
  }, [onShown]);
  // Once nothing waits the list has nothing to say, and no Buchen stands over nothing.
  const none = toBook.count === 0;
  const over = none && answered.length === 0;
  useEffect(() => {
    if (over) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [over]);
  if (over) return null;
  return (
    <div className="umsatz-entries">
      <BookingsHead name={t('umsatz.figures.toBook')} onClose={onClose}>
        {none ? null : <BookNow toBook={toBook} busy={busy} onBook={onBook} />}
      </BookingsHead>
      {/* What was answered under «Offen» is booked there, beside its figures. */}
      {answered.length === 0 ? null : (
        <ul className="umsatz-answered">
          {answered.map((a) => (
            <li key={a.key + a.name}>
              <button type="button" className="umsatz-link" onClick={() => onAnswered(a.key)}>
                {t('umsatz.open.toBookOf', { source: a.name, count: a.n.events, amount: formatMoney(a.n.amountMinor, cur) })}
              </button>
            </li>
          ))}
        </ul>
      )}
      {none ? null : table(review.rows.filter((r) => r.status === 'to_book'))}
    </div>
  );
}

/** The reasons of the import this screen says in its own words (`umsatz.why.<code>`). */
const WHY = [
  'template_skip',
  'needs_attention',
  'zero_amount',
  'event_amended',
  'vat_not_exact',
  'vat_unmapped',
  'vat_not_bookable',
  'vat_outside_duty',
  'vat_purchase_unknown',
  'vat_account_missing',
  'attachment_failed',
  'attachment_not_linked',
  'period_locked',
  'vat_return_ready',
  'before_from_date',
  'test_event',
  'handled_outside',
  'ignored',
  'with_payout',
  'reading_waits',
  'reading_outside',
  'invoice_waits',
  'pair_waits',
  'pays_invoice',
  'duplicate_id',
  'missing_id',
  'id_too_long',
  'invalid_day',
  'invalid_amount',
  'currency_mismatch',
] as const;

/** Why an event is not simply booked: in this screen's words, else in the engine's. */
function whyOf(t: (key: string) => string, row: ReviewRow): string | null {
  const code = row.code ?? row.reason ?? '';
  return (WHY as readonly string[]).includes(code) ? t(`umsatz.why.${code}`) : (row.sentence ?? null);
}

/** What the import does with an event: its glyph, the words on hover. */
function EventStatus({ row, sameAsBooked, sameIdOther }: { row: ReviewRow; sameAsBooked: boolean; sameIdOther: boolean }) {
  const { t } = useI18n();
  // A booked row that carries a code (the producer restated it, or what it states now cannot be read) says so: the
  // warning glyph and the sentence beside "Gebucht", never a plain booked row (code critic r7 M1).
  const bookedNote =
    row.status === 'booked' && sameAsBooked
      ? t('umsatz.status.sameAsBooked')
      : row.status === 'booked' && (row.unreadable === true || (row.code !== null && row.code !== undefined))
        ? (whyOf(t, row) ?? row.code)
        : null;
  const statusWord = sameIdOther
    ? t('umsatz.status.sameIdOther')
    : bookedNote !== null
      ? t('umsatz.status.bookedNote', { note: bookedNote })
      : row.status === 'booked' || row.status === 'to_book'
        ? t(`umsatz.status.${row.status}`)
        : row.code !== null && row.code !== undefined && (DAY_CODES as readonly string[]).includes(row.code)
          ? t(`umsatz.dayCode.${row.code}`)
          : (whyOf(t, row) ?? t(`umsatz.status.${row.status}`));
  const StatusGlyph =
    bookedNote !== null
      ? StatusWarnGlyph
      : row.status === 'booked'
        ? StatusSuccessGlyph
        : row.status === 'to_book'
          ? StatusPendingGlyph
          : row.status === 'refused'
            ? StatusDangerGlyph
            : StatusInactiveGlyph;
  // One plain word; what needs a sentence carries its mark and says it on hover.
  const word = row.status === 'to_book' ? t('umsatz.figures.toBook') : t(`umsatz.status.${row.status}`);
  if (statusWord === t(`umsatz.status.${row.status}`) && row.status !== 'refused' && row.derivation?.ok !== false) return <>{word}</>;
  const wrong = row.derivation?.ok === false ? t('umsatz.derivation.notOk') : null;
  const said = [statusWord, wrong].filter((x) => x !== null).join('. ');
  const Mark = wrong === null ? StatusGlyph : StatusDangerGlyph;
  return (
    <Tooltip content={said}>
      <span tabIndex={0} aria-label={`${word}: ${said}`} role="img" className={`umsatz-status umsatz-status--${row.status}`}>
        <Mark size={16} /> {word}
      </span>
    </Tooltip>
  );
}

/** Who answered and when, the change log's words on the toggle's hover (no reason is asked). */
function inclusionWho(t: (key: string, vars?: Record<string, string | number>) => string, row: ReviewRow): string {
  const i = row.inclusion;
  if (i.actor === null || i.at === null) return '';
  return t('umsatz.answeredBy', { who: i.actor, at: formatDate(bookDayOf(i.at)) });
}

/** A platform fee in basis points as a rate (990: 9.9 %). */
function rateOfBp(bp: number | null): string {
  return bp === null ? '' : `${(bp / 100).toFixed(2).replace(/\.?0+$/, '')} %`;
}

/** Every figure and id of one event's derivation, below its row, beside what the row says; what the refs do not state is left out. */
export function DerivationList({ row, vatShown = false }: { row: ReviewRow; vatShown?: boolean }) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  const d = row.derivation;
  const money = (m: number | null) => (m === null ? null : formatMoney(m, cur));
  const yesNo = (b: boolean | null) => (b === null ? null : t(b ? 'umsatz.derivation.yes' : 'umsatz.derivation.no'));
  const verdict = (b: boolean | null) => (b === null ? null : t(b ? 'umsatz.derivation.ok' : 'umsatz.derivation.notOk'));
  const fee = d?.platformFee;
  const feeText =
    fee === undefined
      ? null
      : fee.waived === true
        ? t('umsatz.derivation.feeWaived', { reason: t(`umsatz.derivation.waiver.${fee.waiverReason ?? 'none'}`) })
        : fee.amountMinor !== null
          ? [rateOfBp(fee.bp), money(fee.amountMinor)].filter((x) => x !== null && x !== '').join(', ')
          : null;
  const items: [string, string | null][] = [
    ['email', row.counterparty.masked || row.counterparty.name === null ? null : row.counterparty.email],
    ['vat', row.vatMinor === null || (vatShown && (d === null || d.vatRatePercent === null)) ? null : [money(row.vatMinor), d !== null && d.vatRatePercent !== null ? `${d.vatRatePercent} %` : null].filter(Boolean).join(', ')],
    ['net', money(row.netMinor)],
    ['payoutNet', money(d?.payoutNetMinor ?? null)],
    ['fee', feeText],
    ['processing', [money(d?.processingFeeMinor ?? null), d?.processingFeeSource ?? null].filter(Boolean).join(', ') || null],
    ['expected', money(d?.coachPayoutExpectedMinor ?? null)],
    ['selfBill', [d?.selfBill.number ?? null, money(d?.selfBill.amountMinor ?? null)].filter(Boolean).join(', ') || null],
    ['transfer', money(d?.coachTransferMinor ?? null)],
    ['adjustment', money(d?.coachPayoutAdjustmentMinor ?? null)],
    ['coachVat', yesNo(d?.coachVatRegistered ?? null)],
    ['producer', d === null ? null : [verdict(d.stated.ok), d.stated.diffMinor !== null && d.stated.diffMinor !== 0 ? money(d.stated.diffMinor) : null].filter(Boolean).join(', ') || null],
    ['till', verdict(d?.till ?? null)],
    ['derivedFrom', d?.derivedFrom ?? null],
    ['sellerRole', d?.sellerRole ?? null],
    ['vatRule', d?.vatRule ?? null],
    ['eventId', row.eventId !== '' ? row.eventId : null],
    ['bookingId', d?.ids.bookingId ?? null],
    ['sessionId', d?.ids.sessionId ?? null],
    ['liveSessionId', d?.ids.liveSessionId ?? null],
    ['paymentIntentId', d?.ids.paymentIntentId ?? null],
    ['chargeId', d?.ids.chargeId ?? row.counterparty.chargeId],
    ['transferId', d?.ids.transferId ?? null],
    ['payoutId', d?.ids.payoutId ?? null],
    ['document', row.counterparty.document],
    ['trimmed', d?.refsTrimmed === true ? t('umsatz.derivation.yes') : null],
  ];
  return (
      <dl className="umsatz-derivation-list">
        {items
          .filter((it): it is [string, string] => it[1] !== null && it[1] !== '')
          .map(([key, value]) => (
            <div key={key} className="umsatz-derivation-item">
              <dt>{t(`umsatz.derivation.field.${key}`)}</dt>
              <dd className={key.endsWith('Id') || key === 'derivedFrom' || key === 'sellerRole' || key === 'vatRule' ? 'umsatz-code' : 'num t-money'}>{value}</dd>
            </div>
          ))}
      </dl>
  );
}
