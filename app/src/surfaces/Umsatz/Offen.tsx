/**
 * «Offen» on top of Umsatz (the owner's pick of 23.12.2026, «Row on the page»): one row per question about a source of
 * turnover, and the row opens below itself, one at a time. Facts on the left, the answers beside them, below them what
 * the chosen answer would do, tried by the engine itself. Nothing is chosen beforehand and no day is filled in.
 *
 * «Übernehmen» stores the answer and books nothing (`book: false`); «Buchen» books exactly what stands on it
 * (`book_settlement_sales` with `expect`). While nothing is booked «Rückgängig» withdraws the answer.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';

import { formatDate, formatMoney, useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { bookDayOf } from '../../lib/bookDay';
import { useSeatNames } from '../../app/useSeatNames';
import { DateField } from '../../components/DateField';
import { HelpHint } from '../../components/HelpHint';
import { Tooltip } from '../../components/Tooltip';
import { ErrorBanner, refusalText } from '../../components/states';
import { RefundOvers, refundOversIn, type RefundOverCredit } from '../../components/RefundOver';
import { LockGlyph } from '../../components/states/glyphs';
import { WholeNumbers } from '../../components/WholeNumbers';
import { AgentMarkGlyph, ChevronDownGlyph, ClockGlyph, DoneCheckGlyph, OpenRingGlyph, StatusDangerGlyph, WarnTriangleGlyph } from '../../components/icons';
import { monthName, type InsightLocale } from '../../components/charts/insightScale';
import { whoSaid } from '../Journal/EntryNotes';
import { amountIn, valueWords } from './boardModel';
import { FactTable, type FactColumn, type FactRow } from './FactTable';
import {
  NONE, plus, proposalOf, questionsOf, sameSource,
  type Events, type Proposal, type Question, type Questions, type QuestionsRead, type SaidSale, type Side, type SourceName, type SourceReadings, type Stated, type ToBookOf,
} from './questions';
import { PageExplain } from '../../components/PageExplain';
import type { PageExplainKey } from '../../components/pageExplains';

type Refusal = Err & { [k: string]: unknown };
/** What an act would do, or its refusal: tried by the engine and taken back. */
type Tried<T> = T | Refusal;
const isRefusal = (x: unknown): x is Refusal => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false;
interface ReadingEffect {
  takenIn: Events;
  outside: Events;
}
interface Period extends Events {
  period: string;
  from: string;
  to: string;
  vatMinor?: number;
}
/** Sales booked otherwise than the answers say now, of every source; the ones about an invoice are shown before filing. */
interface BookedOtherwise extends SourceName {
  what: string;
  about: string;
  others: SourceName[];
  events: number;
  amountMinor: number;
  periods: Period[];
  eventIds: string[];
}
const OTHERWISE = ['booked_beside', 'booked_unplaced', 'own_as_payment', 'payment_unplaced', 'payment_elsewhere'];
/** The word that agrees with the booking, where what the sale is was left open. */
const AGREES: Readonly<Record<string, 'own' | 'payment_of'>> = { booked_unplaced: 'own', payment_unplaced: 'payment_of' };
interface PairView {
  clearing: { source: string | null; other: string | null; sourceName?: string | null; otherName?: string | null };
  sides: { source: { onBooks: Side; waiting: Side }; other: { onBooks: Side; waiting: Side } };
  sameNumber: Events;
  sharedDays: { day: string; source: Events; other: Events }[];
  effect: {
    months: { month: string; payments: Events; own: Events & { vatMinor: number }; waiting: Events }[];
    booked: Events;
    noSale: { month: string; payments: Events }[];
    bookedOtherwise: BookedOtherwise[];
    bothBefore?: { day: string; source: Events; other: Events } | null;
  } | null;
  preview: Refusal | null;
}

const KNOWN = [
  'reading_days_held', 'reading_unknown', 'reading_which', 'reading_rows_unknown', 'reading_unanswered',
  'sales_changed', 'sale_not_open', 'sale_invoice_paid', 'sale_invoice_unknown', 'sale_invoice_currency', 'sale_amount', 'sale_booked', 'sale_booked_payment', 'sale_booked_with_payout', 'sale_reversed_payment', 'sale_reversed_own', 'sale_paid', 'sale_no_answer', 'person_decides', 'settlement_template_missing',
] as const;
const ROWS_SHOWN = 12;
const SALES_SHOWN = 5;

const total = (list: readonly Events[]): Events => list.reduce<Events>((n, e) => plus(n, e), NONE);
const count = (n: number): string => valueWords(n, 'count');
/** «3», «216.50»; nothing where there is nothing. */
const figures = (e: Events): string[] => (e.events === 0 ? ['', ''] : [count(e.events), amountIn(e.amountMinor)]);

interface Act {
  workspaceId: string;
  mayAnswer: boolean;
  phone: boolean;
  names: (s: SourceName) => string;
  /** Sends a write under a key of its own question; reads everything again; the refusal, or null. */
  send: (verb: string, input: Record<string, unknown>) => Promise<{ refusal: Err | null; body: Record<string, unknown> }>;
  say: (text: string) => void;
}

export function OpenQuestions({ workspaceId, read, phone, mayAnswer, openKey, onOpenKey, onChanged, onRules, say }: {
  workspaceId: string;
  read: QuestionsRead;
  phone: boolean;
  mayAnswer: boolean;
  /** The open row, held by the page: Regeln opens one too («Ändern»). */
  openKey: { key: string; change: boolean } | null;
  onOpenKey: (next: { key: string; change: boolean } | null) => void;
  /** Something was booked or answered: the figures of the page are read again. */
  onChanged: () => void;
  onRules: (source: SourceName) => void;
  say: (text: string) => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const id = useId();
  const [said, setSaid] = useState<ReadonlySet<string>>(new Set());
  const [saidSales, setSaidSales] = useState<ReadonlyMap<string, SaidSale>>(new Map());
  const [allSales, setAllSales] = useState(false);
  // Above the rows: the row that booked the refund is gone once nothing is left to book.
  const [overs, setOvers] = useState<RefundOverCredit[]>([]);
  useEffect(() => {
    setSaid(new Set());
    setSaidSales(new Map());
    setAllSales(false);
    setOvers([]);
  }, [workspaceId]);
  const { data, error, reload } = read;
  const names = useMemo(() => sourceNames(data), [data]);

  // One key per question asked of the engine: the same click after a lost answer is one write. After an answer the next
  // click is a new one, also with the same words.
  const keys = useRef(new Map<string, string>());
  const send = useCallback<Act['send']>(
    async (verb, input) => {
      const asked = JSON.stringify([workspaceId, verb, input]);
      const key = keys.current.get(asked) ?? crypto.randomUUID();
      keys.current.set(asked, key);
      setOvers([]);
      const { body } = await client.call(verb, { workspaceId, ...input, idempotencyKey: key });
      const refusal = isErr(body) ? body : null;
      if (refusal === null) setOvers(refundOversIn(body));
      if (refusal?.error !== 'transport_error') keys.current.delete(asked);
      await reload();
      if (refusal === null) onChanged();
      return { refusal, body: body as unknown as Record<string, unknown> };
    },
    [client, workspaceId, reload, onChanged],
  );

  const kept = useMemo(() => (openKey === null ? said : new Set([...said, openKey.key])), [said, openKey]);
  if (error !== null) return <ErrorBanner context="read" error={error} onRetry={() => void reload()} />;
  if (data === null) return null;
  const all = questionsOf(data, kept, saidSales);
  const beyond = <RefundOvers overs={overs} wide={!phone} />;
  if (all.length === 0) return overs.length === 0 ? null : beyond;
  const waiting = all.filter((q) => !q.answered || (q.kind === 'pair' && q.waiting > 0)).length;
  const unbooked = all.reduce((n, q) => n + toBookOf(q), 0);
  const sales = all.filter((q) => q.kind === 'sale' && !q.answered);
  const hidden = allSales ? new Set<string>() : new Set(sales.slice(SALES_SHOWN).map((q) => q.key).filter((k) => k !== openKey?.key));
  const act: Act = { workspaceId, mayAnswer, phone, names, send, say };

  return (
    <section className="umsatz-tile umsatz-open" aria-labelledby={`${id}-title`}>
      <header className="umsatz-open__head">
        <h2 id={`${id}-title`}>{t('umsatz.open.title')}</h2>
        {waiting === 0 && unbooked === 0 ? null : <span className="umsatz-dim num">{waiting > 0 ? count(waiting) : t('umsatz.open.count.toBook', { count: count(unbooked) })}</span>}
      </header>
      {beyond}
      {all
        .filter((q) => !hidden.has(q.key))
        .map((q, i) => {
          const isOpen = openKey?.key === q.key;
          const amber = !q.answered || (q.kind === 'pair' && q.waiting > 0);
          // Answered is not booked: the green check stands for what is on the books, or has nothing to book.
          const mark = amber ? 'waits' : toBookOf(q) > 0 ? 'toBook' : 'answered';
          const change = isOpen && openKey.change;
          return (
            <div key={q.key} className="umsatz-q" data-open={isOpen || undefined}>
              <button type="button" className="umsatz-q__row" aria-expanded={isOpen} aria-controls={isOpen ? `${id}-${i}` : undefined} onClick={() => onOpenKey(isOpen ? null : { key: q.key, change: false })}>
                <span className={amber ? 'umsatz-q__wait' : mark === 'toBook' ? 'umsatz-dim' : 'umsatz-q__done'}>{amber ? <ClockGlyph size={16} /> : mark === 'toBook' ? <OpenRingGlyph size={16} /> : <DoneCheckGlyph size={16} />}<span className="visually-hidden">{t(`umsatz.open.${mark}`)}</span></span>
                <span className="umsatz-q__source">{names(q.source)}</span>
                <b>
                  <WholeNumbers text={titleOf(t, q, names)} />
                </b>
                <span className="umsatz-q__count num">{countOf(t, q, amber)}</span>
                <ChevronDownGlyph size={16} />
              </button>
              {isOpen ? (
                <div className="umsatz-q__body" id={`${id}-${i}`}>
                  <Body
                    key={`${q.key}:${change ? 'change' : 'read'}`}
                    q={q}
                    data={data}
                    act={act}
                    change={change}
                    onAnswered={(sale) => {
                      setSaid((s) => new Set([...s, q.key]));
                      if (sale !== undefined) setSaidSales((m) => new Map([...m, [q.key, sale]]));
                      onOpenKey({ key: q.key, change: false });
                    }}
                    onWithdrawn={() => {
                      setSaid((s) => new Set([...s].filter((k) => k !== q.key)));
                      setSaidSales((m) => new Map([...m].filter(([k]) => k !== q.key)));
                      onOpenKey({ key: q.key, change: false });
                    }}
                    onRules={() => onRules(q.source)}
                  />
                </div>
              ) : null}
            </div>
          );
        })}
      {hidden.size === 0 ? null : (
        <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={() => setAllSales(true)}>
          {t('umsatz.open.allSales', { count: sales.length })}
        </button>
      )}
    </section>
  );
}

type T = ReturnType<typeof useI18n>['t'];

/** The engine keeps the names of sources in small letters; on the page a name starts with a capital. */
export const capital = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);

/** A source by its system; by both names where two sources share one. */
export function sourceNames(data: Questions | null): (s: SourceName) => string {
  const seen = new Map<string, Set<string>>();
  const see = (s: SourceName) => seen.set(s.system.toLowerCase(), (seen.get(s.system.toLowerCase()) ?? new Set()).add(s.processor.toLowerCase()));
  data?.readings.forEach(see);
  data?.sales.forEach(see);
  data?.pairs.pairs.forEach((p) => (see(p.source), see(p.other)));
  data?.pairs.waiting.forEach(see);
  return (s) => ((seen.get(s.system.toLowerCase())?.size ?? 0) > 1 ? `${capital(s.system)} · ${capital(s.processor)}` : capital(s.system));
}

function titleOf(t: T, q: Question, names: Act['names']): string {
  if (q.kind === 'days') return t('umsatz.open.days.title');
  if (q.kind === 'pair') return t('umsatz.open.pair.title', { source: names(q.source), other: names(q.other) });
  if (q.kind === 'left') return t(`umsatz.open.left.${q.toBook.what}`);
  const numbers = [...new Set(q.sale.documents.map((d) => d.number))].join(', ');
  return t(q.sale.kind === 'refund' ? 'umsatz.open.sale.refundTitle' : 'umsatz.open.sale.title', { number: numbers });
}

/** What was answered and is not booked yet. */
const toBookOf = (q: Question): number => (!q.answered ? 0 : q.kind === 'days' ? q.view.toBook.events : q.kind === 'pair' ? q.toBook.reduce((n, s) => n + s.events, 0) : q.toBook.events);

function countOf(t: T, q: Question, amber: boolean): string {
  if (!amber) {
    const open = toBookOf(q);
    return open === 0 ? '' : t('umsatz.open.count.toBook', { count: count(open) });
  }
  if (q.kind === 'sale') return formatMoney(q.sale.amountMinor, 'CHF');
  const n = q.kind === 'days' ? q.reading.waiting.events : q.kind === 'pair' ? q.waiting : 0;
  return t(`umsatz.open.count.${n === 1 ? 'one' : 'other'}`, { count: count(n) });
}

/** A clearing account by its number, its name on hover and focus. */
function Account({ number, name }: { number: string | null; name: string | null }) {
  const { t } = useI18n();
  const words = t('umsatz.open.pair.clearing', { account: number ?? '' }).trim();
  return name === null ? (
    <>{words}</>
  ) : (
    <Tooltip content={name}>
      <span tabIndex={0}>{words}</span>
    </Tooltip>
  );
}

// --- the parts every question shares --------------------------------------------------------------------------------

function useWords() {
  const { t, locale } = useI18n();
  const month = (m: string) => monthName(m, locale as InsightLocale);
  const word = (e: Err) => refusalText(t, e, { own: 'umsatz.open.refusal', known: KNOWN });
  return { t, month, word };
}

const span = (s: Side): string[] => [s.from === null ? '' : formatDate(s.from), s.to === null ? '' : formatDate(s.to), ...figures(s)];

/** The days both sides show: what differs stands open (folded above five), what is equal is folded. */
function SharedDays({ caption, days, names, heads, phone }: { caption: string; days: { day: string; a: Events; b: Events }[]; names: [string, string]; heads: [string, string]; phone: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (days.length === 0) return null;
  const equal = (d: { a: Events; b: Events }) => d.a.events === d.b.events && d.a.amountMinor === d.b.amountMinor;
  const lines = (list: typeof days): FactRow[] =>
    list.map((d) => ({ id: d.day, cells: [formatDate(d.day), ...figures(d.a), ...figures(d.b)], by: [d.day, d.a.events, d.a.amountMinor, d.b.events, d.b.amountMinor] }));
  const sums = (list: typeof days) => [...figures(total(list.map((d) => d.a))), ...figures(total(list.map((d) => d.b)))];
  const group = (key: 'other' | 'equal', list: typeof days): FactRow[] => {
    if (list.length === 0) return [];
    const isOpen = open.has(key);
    const turn = () => setOpen((s) => (isOpen ? new Set([...s].filter((k) => k !== key)) : new Set([...s, key])));
    return [{ id: key, cells: [t(`umsatz.open.shared.${key}`, { count: list.length }), ...sums(list)], open: isOpen, onOpen: turn }, ...(isOpen ? lines(list) : [])];
  };
  const [differ, same] = [days.filter((d) => !equal(d)), days.filter(equal)];
  const columns: FactColumn[] = [{ head: t('umsatz.open.col.day') }, { head: heads[0], starts: true }, { head: 'CHF' }, { head: heads[1], starts: true }, { head: 'CHF' }];
  return (
    <FactTable
      caption={caption}
      phone={phone}
      sortable
      columns={columns}
      groups={[{ head: names[0], span: 2 }, { head: names[1], span: 2 }]}
      rows={[...(differ.length > 5 ? group('other', differ) : lines(differ)), ...group('equal', same)]}
      total={[t('umsatz.open.shared.total', { count: days.length }), ...sums(days)]}
    />
  );
}

/** Per MWST period what a refusal or a remark is about. */
function Periods({ list, word, vat = false, phone = false }: { list: readonly Period[]; word: string; vat?: boolean; phone?: boolean }) {
  const { t } = useI18n();
  // On a phone the last day stands below the first, and the VAT below its turnover.
  const days = (p: Period): ReactNode => (phone ? <span className="umsatz-under">{formatDate(p.from)}<span className="umsatz-dim">{`–${formatDate(p.to)}`}</span></span> : `${formatDate(p.from)}–${formatDate(p.to)}`);
  const amounts = (p: Period): ReactNode[] => {
    const tax = amountIn(p.vatMinor ?? 0);
    if (!vat) return [amountIn(p.amountMinor)];
    return phone ? [<span key="amount" className="umsatz-under">{amountIn(p.amountMinor)}<span className="umsatz-dim">{t('umsatz.open.col.vatOf', { amount: tax })}</span></span>] : [amountIn(p.amountMinor), tax];
  };
  return (
    <FactTable
      caption={word}
      phone={phone}
      columns={[{ head: '' }, { head: word }, { head: 'CHF' }, ...(vat && !phone ? [{ head: t('umsatz.open.col.vat') }] : [])]}
      rows={list.map((p) => ({ id: p.from, cells: [days(p), count(p.events), ...amounts(p)] }))}
    />
  );
}

function Note({ bad = false, children }: { bad?: boolean; children: ReactNode }) {
  return (
    <div className={bad ? 'umsatz-note umsatz-note--bad' : 'umsatz-note'} role={bad ? 'alert' : undefined}>
      {bad ? <StatusDangerGlyph size={16} /> : <WarnTriangleGlyph size={16} />}
      <div>{children}</div>
    </div>
  );
}

/** One answer of the group; what belongs to it stands under it while it is chosen. */
function Answers({ label, value, options, disabled, onChange }: { label: string; value: string | null; options: { value: string; label: string; more?: ReactNode; always?: boolean }[]; disabled: boolean; onChange: (v: string) => void }) {
  const refs = useRef(new Map<string, HTMLButtonElement | null>());
  const move = (from: number, by: number) => {
    const next = options[(from + by + options.length) % options.length];
    if (next === undefined || disabled) return;
    refs.current.get(next.value)?.focus();
    onChange(next.value);
  };
  return (
    <div role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} className="umsatz-answers">
      {options.map((o, i) => {
        const on = value === o.value;
        return (
          <div key={o.value} className="umsatz-answer" data-on={on || undefined}>
            <button
              ref={(n) => void refs.current.set(o.value, n)}
              type="button"
              role="radio"
              aria-checked={on}
              aria-disabled={disabled || undefined}
              tabIndex={on || (value === null && i === 0) ? 0 : -1}
              onClick={() => (disabled ? undefined : onChange(o.value))}
              onKeyDown={(e) => {
                const by = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
                if (by === 0) return;
                e.preventDefault();
                move(i, by);
              }}
            >
              <i aria-hidden="true" />
              {o.label}
            </button>
            {o.more !== undefined && (on || o.always === true) ? <div className="umsatz-answer__more">{o.more}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function DayPick({ label, placeholder, value, onChange, disabled, invalid = false }: { label: string; placeholder?: string; value: string | null; onChange: (iso: string | null) => void; disabled: boolean; invalid?: boolean }) {
  return (
    <span className="umsatz-daypick">
      <span aria-hidden="true">{label}</span>
      <DateField draft value={value} onChange={onChange} ariaLabel={label} placeholder={placeholder} disabled={disabled} invalid={invalid} />
    </span>
  );
}

/** An act of the card. While it cannot act it stays, with its cause on hover and focus; without the right with a padlock too. */
function ActButton({ look, cause = null, busy, locked, onClick, children }: { look: string; cause?: string | null; busy: boolean; locked: boolean; onClick: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const why = locked ? t('umsatz.open.noRight') : cause;
  const button = (
    <button type="button" className={`btn ${look}`} aria-disabled={why !== null || busy || undefined} onClick={() => (why === null && !busy ? onClick() : undefined)}>
      {locked ? <LockGlyph size={14} /> : null}
      {children}
    </button>
  );
  return why === null ? button : <Tooltip content={why}>{button}</Tooltip>;
}

/** The one act of an open question. */
function Take({ cause, busy, locked, onTake }: { cause: string | null; busy: boolean; locked: boolean; onTake: () => void }) {
  const { t } = useI18n();
  return (
    <ActButton look="umsatz-take" cause={cause} busy={busy} locked={locked} onClick={onTake}>
      {t('umsatz.open.take')}
    </ActButton>
  );
}

function Said({ sentence, stated }: { sentence: string; stated: Pick<Stated, 'actor' | 'at'> | null }) {
  const { t } = useI18n();
  const seat = useSeatNames();
  const who = stated === null ? '' : whoSaid(seat(stated.actor), t);
  return (
    <p className="umsatz-said">
      <b>{sentence}</b>
      {stated === null ? null : <span className="umsatz-dim">{who === '' ? t('umsatz.open.answeredOn', { day: formatDate(bookDayOf(stated.at)) }) : `${who}, ${formatDate(bookDayOf(stated.at))}`}</span>}
    </p>
  );
}

/** The agent's answer, for a person to take or leave. */
function ProposalRow({ words, proposal, act, onTaken }: { words: string; proposal: Proposal; act: Act; onTaken: () => void }) {
  const { t, word } = useWords();
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const decide = async (verb: 'approve_drafted_action' | 'reject_drafted_action') => {
    setBusy(true);
    const { refusal } = await act.send(verb, { actionId: proposal.actionId });
    setBusy(false);
    setError(refusal);
    if (refusal === null && verb === 'approve_drafted_action') onTaken();
  };
  return (
    <>
      <div className="umsatz-proposal">
        <span className="umsatz-dim umsatz-proposal__who">
          <AgentMarkGlyph size={16} />
          {t('umsatz.open.agent')}
        </span>
        <b>{words}</b>
        <span className="umsatz-proposal__acts">
          <ActButton look="btn--sm umsatz-take" busy={busy} locked={!act.mayAnswer} onClick={() => void decide('approve_drafted_action')}>
            {t('umsatz.open.take')}
          </ActButton>
          <ActButton look="btn--secondary btn--sm" busy={busy} locked={!act.mayAnswer} onClick={() => void decide('reject_drafted_action')}>
            {t('umsatz.open.leave')}
          </ActButton>
        </span>
      </div>
      {error === null ? null : <Note bad>{word(error)}</Note>}
    </>
  );
}

/** Buchen, Rückgängig, Regeln: what stands under an answer. */
function After({ toBook, booked, locked, onBook, onUndo, undoCause = null, onRules, rulesOf, withPayout = false }: { toBook: { key: string; label: string; n: Events }[]; booked: Events; locked: boolean; onBook: (key: string) => Promise<void>; onUndo: (() => Promise<void>) | null; undoCause?: string | null; onRules: () => void; rulesOf: string; withPayout?: boolean }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const run = (f: () => Promise<void>) => {
    setBusy(true);
    void f().finally(() => setBusy(false));
  };
  return (
    <div className="umsatz-after">
      {toBook.map((b) => {
        const words = t(toBook.length > 1 ? 'umsatz.open.bookOf' : 'umsatz.open.book', { source: b.label, count: count(b.n.events), amount: formatMoney(b.n.amountMinor, 'CHF') });
        return locked ? (
          <ActButton key={b.key} look="btn--secondary" busy={false} locked onClick={() => undefined}>
            {words}
          </ActButton>
        ) : (
          <button key={b.key} type="button" className="btn btn--accent" data-money-commit="book_settlement_sales" disabled={busy} onClick={() => run(() => onBook(b.key))}>
            {words}
          </button>
        );
      })}
      {toBook.length === 0 && booked.events > 0 ? (
        <span className="umsatz-booked">
          {withPayout ? null : <DoneCheckGlyph size={16} />}
          {t(withPayout ? 'umsatz.open.withPayout' : 'umsatz.open.booked', { count: count(booked.events), amount: formatMoney(booked.amountMinor, 'CHF') })}
        </span>
      ) : null}
      {onUndo === null && undoCause === null ? null : (
        <ActButton look="btn--ghost" cause={onUndo === null ? undoCause : null} busy={busy} locked={locked} onClick={() => (onUndo === null ? undefined : run(onUndo))}>
          {t('umsatz.open.undo')}
        </ActButton>
      )}
      {locked ? null : (
        <button type="button" className="btn btn--ghost" onClick={onRules}>
          {t('umsatz.open.rules', { source: rulesOf })}
        </button>
      )}
    </div>
  );
}

/** Books what stands on the button; what the import refused is named. */
function useBooking(act: Act) {
  const { t, word } = useWords();
  const [failed, setFailed] = useState<string | null>(null);
  const book = async (source: SourceName, what: 'rows' | ToBookOf['what'], expect: Events, eventIds?: string[]): Promise<boolean> => {
    const { refusal, body } = await act.send('book_settlement_sales', { system: source.system, processor: source.processor, what, expect: { events: expect.events, amountMinor: expect.amountMinor }, ...(eventIds === undefined ? {} : { eventIds }) });
    if (refusal !== null) {
      setFailed(word(refusal));
      return false;
    }
    const { booked = 0, refused = [] } = body as { booked?: number; refused?: { code: string }[] };
    const why = [...new Set(refused.map((r) => refusalText(t, r.code, { own: 'umsatz.why' })))].join('; ');
    setFailed(refused.length === 0 ? null : t(`umsatz.open.${what === 'fees' ? 'notBookedFees' : 'notBooked'}.${refused.length === 1 ? 'one' : 'other'}`, { count: refused.length, why }));
    act.say(t('umsatz.booked', { count: booked }));
    return refused.length === 0;
  };
  return { book, failed: failed === null ? null : <Note bad>{failed}</Note>, setFailed };
}

interface BodyProps<Q extends Question> {
  q: Q;
  data: Questions;
  act: Act;
  change: boolean;
  onAnswered: (sale?: SaidSale) => void;
  onWithdrawn: () => void;
  onRules: () => void;
}

function Body(props: BodyProps<Question>) {
  const { q } = props;
  if (q.kind === 'days') return <DaysBody {...props} q={q} />;
  if (q.kind === 'pair') return <PairBody {...props} q={q} />;
  if (q.kind === 'sale') return <SaleBody {...props} q={q} />;
  return <LeftBody {...props} q={q} />;
}

function Hint({ title, of, other }: { title: string; of: PageExplainKey; other?: string }) {
  return <PageExplain of={of} {...(other === undefined ? {} : { values: { other } })} draw={(say) => <span className="umsatz-q__hint"><HelpHint label={title} title={title} body={say.said.join(' ')} /></span>} />;
}

// --- which days -----------------------------------------------------------------------------------------------------

/** «Feed», «Datei»; with its id columns where a source has two files. */
function doorName(t: T, view: SourceReadings, reading: string): string {
  const r = view.readings.find((x) => x.reading === reading);
  if (r === undefined || r.door === 'producer') return t('umsatz.open.days.feed');
  const twoFiles = view.readings.filter((x) => x.door === 'table').length > 1;
  return twoFiles && r.idColumns !== null ? t('umsatz.open.days.fileBy', { columns: r.idColumns.join(', ') }) : t('umsatz.open.days.file');
}

export function daysSentence(t: T, view: SourceReadings, reading: string, s: { answer: string; from: string | null; to?: string | null }): string {
  const the = (id: string): string => { const r = view.readings.find((x) => x.reading === id); const door = doorName(t, view, id); return t(r === undefined || r.door === 'producer' ? 'umsatz.open.days.theFeed' : 'umsatz.open.days.theFile', { door }); };
  const file = the(reading);
  const other = view.readings.filter((r) => r.reading !== reading && (r.onBooks.events > 0 || (r.statement !== null && r.statement.answer !== 'never'))).map((r) => the(r.reading)).join(', ');
  if (s.answer !== 'days') return capital(t(`umsatz.open.days.said.${s.answer}`, { file, other }));
  return capital(t(s.to === null || s.to === undefined ? 'umsatz.open.days.said.from' : 'umsatz.open.days.said.fromTo', { file, other, from: formatDate(s.from ?? ''), to: s.to === null || s.to === undefined ? '' : formatDate(s.to) }));
}

function DaysBody({ q, data, act, change, onAnswered, onWithdrawn, onRules }: BodyProps<Extract<Question, { kind: 'days' }>>) {
  const { t, month, word } = useWords();
  const client = useClient();
  const { view, reading } = q;
  const source = { system: view.system, processor: view.processor };
  const before = change ? reading.statement : null;
  const [answer, setAnswer] = useState<string | null>(before?.answer ?? null);
  const [from, setFrom] = useState<string | null>(before?.from ?? null);
  const [to, setTo] = useState<string | null>(before?.to ?? null);
  const [tried, setTried] = useState<Tried<ReadingEffect> | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const booking = useBooking(act);
  const others = view.readings.filter((r) => r.reading !== reading.reading && (r.onBooks.events > 0 || (r.statement !== null && r.statement.answer !== 'never')));

  const inverted = answer === 'days' && from !== null && to !== null && to < from;
  const cause = answer === null ? t('umsatz.open.cause.choose') : answer === 'days' && from === null ? t('umsatz.open.cause.from') : inverted ? t('umsatz.open.cause.inverted') : null;
  const input = useMemo(
    () => ({ system: view.system, processor: view.processor, reading: reading.reading, answer, ...(answer === 'days' ? { from, ...(to === null ? {} : { to }), ...(others.length > 1 ? { instead: others.map((o) => o.reading) } : {}) } : {}) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view.system, view.processor, reading.reading, answer, from, to, others.length],
  );
  const asking = !q.answered || change;
  useEffect(() => {
    setTried(null);
    setError(null);
    if (!asking || cause !== null) return undefined;
    let live = true;
    void client.call('settlement_readings', { workspaceId: act.workspaceId, system: input.system, processor: input.processor, preview: { act: 'state_settlement_reading', ...input } }).then(({ body }) => {
      if (live) setTried(isErr(body) ? (body as Refusal) : (body as unknown as { preview: Tried<ReadingEffect> }).preview);
    });
    return () => {
      live = false;
    };
  }, [client, act.workspaceId, input, asking, cause]);

  const [counted, outside] = [reading.counted, reading.outside.months];
  const toBook = view.toBook;
  if (!asking) {
    const onBooks = total(counted.map((m) => ({ events: m.events - m.toBook.events, amountMinor: m.amountMinor - m.toBook.amountMinor })));
    const undo = async () => {
      const { refusal } = await act.send('state_settlement_reading', { ...source, reading: reading.reading, answer: 'withdraw', book: false });
      setError(refusal);
      if (refusal === null) onWithdrawn();
    };
    return (
      <>
        <Said sentence={daysSentence(t, view, reading.reading, reading.statement as Stated)} stated={reading.statement} />
        <DaysEffect act={act} view={view} reading={reading} month={month} counted={counted} outside={outside} booked={toBook.events === 0 && onBooks.events > 0} onError={setError} />
        {error === null ? null : <Note bad>{word(error)}</Note>}
        {booking.failed}
        <After
          toBook={toBook.events === 0 ? [] : [{ key: 'rows', label: act.names(source), n: toBook }]}
          booked={onBooks}
          withPayout={data.withPayout}
          locked={!act.mayAnswer}
          onBook={async () => void (await booking.book(source, 'rows', toBook))}
          onUndo={onBooks.events === 0 ? undo : null}
          onRules={onRules}
          rulesOf={act.names(source)}
        />
      </>
    );
  }

  const shared = view.sharedDays.flatMap((d) => {
    const mine = d.sides.find((s) => s.reading === reading.reading);
    const theirs = d.sides.filter((s) => s.reading !== reading.reading);
    return mine === undefined || theirs.length === 0 ? [] : [{ day: d.day, a: total(theirs), b: mine }];
  });
  const refused = isRefusal(tried) ? tried : null;
  const effect = isRefusal(tried) ? null : tried;
  const held = refused?.error === 'reading_days_held' ? ((refused.held as { reading: string; periods: Period[] }[] | undefined) ?? []) : [];
  const own = held.some((h) => h.reading === reading.reading);
  const proposal = proposalOf(q, data.proposals);
  const take = async () => {
    setBusy(true);
    const { refusal } = await act.send('state_settlement_reading', { ...input, book: false });
    setBusy(false);
    setError(refusal);
    if (refusal === null) onAnswered();
  };
  const otherNames = [...new Set(others.map((o) => doorName(t, view, o.reading)))].join(', ');
  const fileName = doorName(t, view, reading.reading);
  return (
    <>
      <Hint title={t('umsatz.open.days.title')} of="turnoverDays" />
      {proposal === null ? null : <ProposalRow words={daysSentence(t, view, reading.reading, proposal.payload as unknown as Stated)} proposal={proposal} act={act} onTaken={() => onAnswered()} />}
      <div className="umsatz-work">
        <div className="umsatz-work__facts">
          <FactTable
            caption={t('umsatz.open.days.title')}
            phone={act.phone}
            columns={[{ head: '' }, { head: t('umsatz.open.col.first') }, { head: t('umsatz.open.col.last') }, { head: t('umsatz.open.col.sales') }, { head: 'CHF' }]}
            rows={[
              ...others.map((o) => ({ id: o.reading, cells: [t('umsatz.open.days.inBook', { door: doorName(t, view, o.reading) }), ...span(o.onBooks)] })),
              ...(reading.onBooks.events === 0 ? [] : [{ id: 'own', cells: [t('umsatz.open.days.inBook', { door: fileName }), ...span(reading.onBooks)] }]),
              ...(reading.waiting.events === 0 ? [] : [{ id: reading.reading, cells: [t('umsatz.open.days.inFile', { door: fileName }), ...span(reading.waiting)] }]),
            ]}
          />
          <SharedDays caption={t('umsatz.open.shared.caption')} days={shared} names={[otherNames, fileName]} heads={[t('umsatz.open.col.sales'), t('umsatz.open.col.sales')]} phone={act.phone} />
        </div>
        <div className="umsatz-work__answers">
          <Answers
            label={t('umsatz.open.days.title')}
            value={answer}
            disabled={!act.mayAnswer}
            onChange={setAnswer}
            options={[
              {
                value: 'days',
                label: t('umsatz.open.days.answer.days'),
                always: true,
                more: (
                  <>
                    <DayPick label={t('umsatz.open.days.from')} value={from} disabled={!act.mayAnswer} invalid={answer === 'days' && held.length > 0} onChange={(d) => (setFrom(d), d === null ? undefined : setAnswer('days'))} />
                    <DayPick label={t('umsatz.open.days.to')} placeholder={t('umsatz.open.days.openEnd')} value={to} disabled={!act.mayAnswer} invalid={inverted} onChange={(d) => (setTo(d), d === null ? undefined : setAnswer('days'))} />
                  </>
                ),
              },
              { value: 'beside', label: t('umsatz.open.days.answer.beside') },
              { value: 'never', label: t('umsatz.open.days.answer.never') },
            ]}
          />
          {refused === null ? null : (
            <Note bad>
              <p>{refused.error === 'reading_days_held' ? t(own ? 'umsatz.open.days.heldOwn' : 'umsatz.open.days.held', { door: own ? fileName : otherNames }) : word(refused)}</p>
              {held.map((h) => (
                <Periods key={h.reading} list={h.periods} word={t('umsatz.open.col.sales')} />
              ))}
            </Note>
          )}
          {error === null || refused !== null ? null : <Note bad>{word(error)}</Note>}
          {effect === null ? null : (
            <FactTable
              caption={t('umsatz.open.effect')}
              columns={[{ head: fileName }, { head: t('umsatz.open.col.sales') }, { head: 'CHF' }]}
              rows={[
                { id: 'in', cells: [t('umsatz.open.days.counts'), ...figures(plus(reading.onBooks, effect.takenIn))] },
                { id: 'out', cells: [t('umsatz.open.days.outside'), ...figures(effect.outside)] },
              ]}
            />
          )}
          <Take cause={cause ?? (refused === null ? null : t('umsatz.open.cause.refused'))} busy={busy || effect === null} locked={!act.mayAnswer} onTake={() => void take()} />
        </div>
      </div>
    </>
  );
}

interface OpenRow {
  id: string;
  state: string;
  kind: string;
  day: string;
  amountMinor: number;
  documentNumber: string | null;
  byHand: boolean;
}

/** After the answer: what counts and what stands outside, by month; a month with rows outside opens them. */
function DaysEffect({ act, view, reading, month, counted, outside, booked, onError }: { act: Act; view: SourceReadings; reading: Extract<Question, { kind: 'days' }>['reading']; month: (m: string) => string; counted: (Events & { month: string })[]; outside: (Events & { month: string })[]; booked: boolean; onError: (e: Err | null) => void }) {
  const { t } = useI18n();
  const client = useClient();
  const [open, setOpen] = useState<string | null>(null);
  const [rows, setRows] = useState<{ month: string; list: OpenRow[] } | null>(null);
  const [all, setAll] = useState(false);
  const source = { system: view.system, processor: view.processor };
  const months = [...new Set([...counted, ...outside].map((m) => m.month))].sort();
  const byHand = reading.counted.reduce((n, m) => n + m.toBook.events, 0);
  useEffect(() => {
    if (open === null) return undefined;
    let live = true;
    void (async () => {
      const list: OpenRow[] = [];
      for (let offset = 0; ; ) {
        const { body } = await client.call('settlement_readings', { workspaceId: act.workspaceId, system: view.system, processor: view.processor, reading: reading.reading, offset });
        if (!live) return;
        if (isErr(body)) return onError(body);
        const page = (body as unknown as { rows: { total: number; list: OpenRow[] } }).rows;
        list.push(...page.list);
        offset += page.list.length;
        // Oldest first: once a later month shows, this one is whole.
        if (page.list.length === 0 || offset >= page.total || page.list[page.list.length - 1]!.day.slice(0, 7) > open) break;
      }
      setRows({ month: open, list: list.filter((r) => r.day.startsWith(open) && !r.kind.startsWith('bank_payout') && (r.state !== 'waiting' || r.byHand)) });
    })();
    return () => {
      live = false;
    };
    // The rows are read again when the figures of the reading change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, act.workspaceId, view.system, view.processor, reading.reading, open, byHand, reading.outside.events]);
  const answer = async (r: OpenRow) => {
    const put = r.state === 'waiting';
    const { refusal } = await act.send('answer_settlement_rows', { ...source, reading: reading.reading, answer: put ? 'seen' : 'take_in', ids: [r.id], book: false });
    onError(refusal);
  };
  const list = rows !== null && rows.month === open ? rows.list : null;
  const below =
    list === null ? null : (
      <>
        <FactTable
          caption={open === null ? '' : month(open)}
          columns={[{ head: t('umsatz.open.col.day') }, { head: t('umsatz.open.col.number') }, { head: 'CHF' }, { head: '' }]}
          rows={(all ? list : list.slice(0, ROWS_SHOWN)).map((r) => ({
            id: r.id,
            cells: [
              formatDate(r.day),
              r.documentNumber ?? '',
              amountIn(r.amountMinor),
              act.mayAnswer ? (
                <button type="button" className="umsatz-link" aria-label={t(r.state === 'waiting' ? 'umsatz.open.days.putBackOne' : 'umsatz.open.days.takeInOne', { number: r.documentNumber ?? formatDate(r.day), amount: formatMoney(r.amountMinor, 'CHF') })} onClick={() => void answer(r)}>
                  {t(r.state === 'waiting' ? 'umsatz.open.days.putBack' : 'umsatz.open.days.takeIn')}
                </button>
              ) : null,
            ],
          }))}
        />
        {all || list.length <= ROWS_SHOWN ? null : (
          <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={() => setAll(true)}>
            {t('umsatz.board.showAll', { count: list.length })}
          </button>
        )}
      </>
    );
  const of = (l: (Events & { month: string })[], m: string): Events => l.find((x) => x.month === m) ?? NONE;
  return (
    <FactTable
      caption={t('umsatz.open.effect')}
      phone={act.phone}
      columns={[{ head: doorName(t, view, reading.reading) }, { head: t('umsatz.open.col.sales'), starts: true }, { head: 'CHF' }, { head: t('umsatz.open.col.sales'), starts: true }, { head: 'CHF' }]}
      groups={[{ head: t(booked ? 'umsatz.open.days.isBooked' : 'umsatz.open.days.counts'), span: 2 }, { head: t('umsatz.open.days.outside'), span: 2 }]}
      rows={months.map((m) => ({
        id: m,
        cells: [month(m), ...figures(of(counted, m)), ...figures(of(outside, m))],
        ...(of(outside, m).events > 0 || open === m ? { open: open === m, onOpen: () => (setAll(false), setOpen(open === m ? null : m)), below } : {}),
      }))}
      total={[t('umsatz.open.total'), ...figures(total(counted)), ...figures(total(outside))]}
    />
  );
}

// --- two sources ----------------------------------------------------------------------------------------------------

export function pairSentence(t: T, names: Act['names'], s: { answer: string; from: string | null }, on: SourceName, other: SourceName): string {
  return t(`umsatz.open.pair.said.${s.answer}${s.from === null && s.answer !== 'own' ? 'Always' : ''}`, { source: names(on), other: names(other), from: s.from === null ? '' : formatDate(s.from) });
}

function PairBody({ q, data, act, change, onAnswered, onWithdrawn, onRules }: BodyProps<Extract<Question, { kind: 'pair' }>>) {
  const { t, month, word } = useWords();
  const client = useClient();
  const { source, other } = q;
  const [me, them] = [act.names(source), act.names(other)];
  const before = change ? q.statement : null;
  const [answer, setAnswer] = useState<string | null>(before === null ? null : before.answer === 'payments' ? (q.statedOn !== null && sameSource(q.statedOn, source) ? 'mine' : 'theirs') : before.answer);
  const [from, setFrom] = useState<string | null>(before?.from ?? null);
  const [view, setView] = useState<PairView | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const booking = useBooking(act);
  const asking = !q.answered || change;
  const cause = answer === null ? t('umsatz.open.cause.choose') : answer !== 'own' && from === null ? t('umsatz.open.cause.from') : null;
  const statement = useMemo(() => {
    const [on, of] = answer === 'theirs' ? [other, source] : [source, other];
    return { system: on.system, processor: on.processor, others: [{ system: of.system, processor: of.processor }], answer: answer === 'mine' || answer === 'theirs' ? 'payments' : answer, ...(answer === 'own' ? {} : { from }) };
  }, [answer, from, source, other]);
  const asked = JSON.stringify([source, other, asking && cause === null ? statement : null]);
  useEffect(() => {
    let live = true;
    const [s, o, preview] = JSON.parse(asked) as [SourceName, SourceName, Record<string, unknown> | null];
    void client.call('settlement_pair_questions', { workspaceId: act.workspaceId, system: s.system, processor: s.processor, other: { system: o.system, processor: o.processor }, ...(preview === null ? {} : { preview }) }).then(({ body }) => {
      if (!live) return;
      if (isErr(body)) return setError(body);
      setError(null);
      setView((body as unknown as { pair: PairView }).pair);
    });
    return () => {
      live = false;
    };
    // Read again when the card was read again: an answer or a booking changed the figures.
  }, [client, act.workspaceId, asked, data]);

  if (view === null) return error === null ? null : <Note bad>{word(error)}</Note>;
  const { effect } = view;
  const account = <Account number={view.clearing.other} name={view.clearing.otherName ?? null} />;
  const warnings =
    effect === null ? null : (
      <>
        {effect.noSale.length === 0 ? null : (
          <Note>
            {effect.noSale.map((m) => (
              <p key={m.month}>{t(`umsatz.open.pair.noSale.${m.payments.events === 1 ? 'one' : 'other'}`, { month: month(m.month), count: m.payments.events, amount: formatMoney(m.payments.amountMinor, 'CHF'), other: them })}</p>
            ))}
          </Note>
        )}
        {effect.bothBefore ? (
          <Note>
            <p>{t('umsatz.open.pair.bothBefore', { from: formatDate(effect.bothBefore.day), source: me, other: them, count: count(effect.bothBefore.source.events), amount: formatMoney(effect.bothBefore.source.amountMinor, 'CHF'), otherCount: count(effect.bothBefore.other.events), otherAmount: formatMoney(effect.bothBefore.other.amountMinor, 'CHF') })}</p>
          </Note>
        ) : null}
        {effect.bookedOtherwise
          .filter((b) => b.about === 'pair' && OTHERWISE.includes(b.what) && (sameSource(b, source) || sameSource(b, other)))
          .map((b) => (
            <Note key={JSON.stringify([b.what, b.system, b.processor, b.others])}>
              <p>{t(`umsatz.open.pair.otherwise.${b.what}`, { source: act.names(b), other: b.others.map(act.names).join(', ') })}</p>
              <Periods list={b.periods} word={t('umsatz.open.col.sales')} vat phone={act.phone} />
              {asking || AGREES[b.what] === undefined ? null : <SayLinks act={act} source={b} other={b.others[0] ?? other} answers={[AGREES[b.what]!]} name={t('umsatz.open.pair.every', { count: count(b.eventIds.length) })} amountMinor={b.eventIds.length < b.events ? null : b.amountMinor} ids={b.eventIds} onError={setError} visibleName />}
            </Note>
          ))}
      </>
    );
  if (!asking) {
    const waits = data.pairs.waiting.filter((w) => sameSource(w, source)).flatMap((w) => w.list.filter((e) => e.why !== 'not_stated' && e.others.some((o) => sameSource(o, other))));
    // Its sale was read in the other source and waits for the days there: nothing to say of it here.
    const unread = waits.filter((e) => e.why === 'reading_waits');
    const asks = waits.filter((e) => e.why !== 'reading_waits');
    // A phone has no room for a third group: the list below, or the remark, says what waits.
    const showWaits = !act.phone && (effect?.months ?? []).some((m) => m.waiting.events > 0);
    const undo = async () => {
      const { refusal } = await act.send('state_settlement_pair', { system: source.system, processor: source.processor, others: [{ system: other.system, processor: other.processor }], answer: 'withdraw', book: false });
      setError(refusal);
      if (refusal === null) onWithdrawn();
    };
    const months = effect?.months ?? [];
    const showOwn = months.some((m) => m.own.events > 0);
    const vatOf = (o: Events & { vatMinor: number }): string => (o.events === 0 ? '' : amountIn(o.vatMinor));
    // On a phone the VAT stands below its turnover, not beside it.
    const ownCells = (o: Events & { vatMinor: number }): ReactNode[] => (act.phone ? [figures(o)[0], o.events === 0 ? '' : <span className="umsatz-under">{figures(o)[1]}<span className="umsatz-dim">{t('umsatz.open.col.vatOf', { amount: vatOf(o) })}</span></span>] : [...figures(o), vatOf(o)]);
    const cells = (p: Events, o: Events & { vatMinor: number }, w: Events): ReactNode[] => [...figures(p), ...(showOwn ? ownCells(o) : []), ...(showWaits ? figures(w) : [])];
    const counts = total(months.flatMap((m) => [m.payments, m.own]));
    const own = { ...total(months.map((m) => m.own)), vatMinor: months.reduce((n, m) => n + m.own.vatMinor, 0) };
    return (
      <>
        <Said sentence={pairSentence(t, act.names, q.statement as Stated, q.statedOn ?? source, sameSource(q.statedOn ?? source, source) ? other : source)} stated={q.statement} />
        <FactTable
          caption={t('umsatz.open.effect')}
          phone={act.phone}
          columns={[
            { head: me },
            { head: t(act.phone ? 'umsatz.open.col.count' : 'umsatz.open.col.payments'), starts: true },
            { head: 'CHF' },
            ...(showOwn ? [{ head: t(act.phone ? 'umsatz.open.col.count' : 'umsatz.open.col.sales'), starts: true }, { head: 'CHF' }, ...(act.phone ? [] : [{ head: t('umsatz.open.col.vat') }])] : []),
            ...(showWaits ? [{ head: t(act.phone ? 'umsatz.open.col.count' : 'umsatz.open.col.payments'), starts: true }, { head: 'CHF' }] : []),
          ]}
          groups={[{ head: account, span: 2 }, ...(showOwn ? [{ head: t('umsatz.open.pair.own'), span: act.phone ? 2 : 3 }] : []), ...(showWaits ? [{ head: t('umsatz.open.pair.waits'), span: 2 }] : [])]}
          rows={months.map((m) => ({ id: m.month, cells: [month(m.month), ...cells(m.payments, m.own, m.waiting)] }))}
          total={[t('umsatz.open.total'), ...cells(total(months.map((m) => m.payments)), own, total(months.map((m) => m.waiting)))]}
        />
        {warnings}
        {unread.length === 0 ? null : <Note>{t(`umsatz.open.pair.unread.${unread.length === 1 ? 'one' : 'other'}`, { count: count(unread.length), other: them })}</Note>}
        {asks.length === 0 ? null : <WaitingRows act={act} source={source} other={other} rows={asks} onError={setError} />}
        {error === null ? null : <Note bad>{word(error)}</Note>}
        {booking.failed}
        <After
          toBook={q.toBook.map((s) => ({ key: s.system + s.processor, label: act.names(s), n: s }))}
          booked={data.withPayout ? { events: counts.events, amountMinor: counts.amountMinor } : (effect?.booked ?? NONE)}
          withPayout={data.withPayout}
          locked={!act.mayAnswer}
          onBook={async (key) => {
            const s = q.toBook.find((x) => x.system + x.processor === key);
            if (s !== undefined) await booking.book(s, 'sales', s);
          }}
          onUndo={(effect?.booked.events ?? 0) === 0 ? undo : null}
          undoCause={t('umsatz.open.cause.bookedPair')}
          onRules={onRules}
          rulesOf={me}
        />
      </>
    );
  }

  const refused = cause === null && view.preview !== null && isErr(view.preview) ? view.preview : null;
  const ready = cause === null && view.preview !== null && refused === null;
  const proposal = proposalOf(q, data.proposals);
  const take = async () => {
    setBusy(true);
    const { refusal } = await act.send('state_settlement_pair', { ...statement, book: false });
    setBusy(false);
    setError(refusal);
    if (refusal === null) onAnswered();
  };
  const day = <DayPick label={t('umsatz.open.pair.from')} value={from} onChange={setFrom} disabled={!act.mayAnswer} />;
  const side = (s: { onBooks: Side; waiting: Side }, name: string) => [
    ...(s.onBooks.events === 0 ? [] : [{ id: `${name}:book`, cells: [t('umsatz.open.pair.inBook', { source: name }), ...span(s.onBooks)] }]),
    ...(s.waiting.events === 0 ? [] : [{ id: `${name}:wait`, cells: [t('umsatz.open.pair.waitsOf', { source: name }), ...span(s.waiting)] }]),
  ];
  const own = total(effect?.months.map((m) => m.own) ?? []);
  const waits = total(effect?.months.map((m) => m.waiting) ?? []);
  return (
    <>
      <Hint title={t('umsatz.open.pair.title', { source: me, other: them })} of="turnoverPair" other={them} />
      {proposal === null ? null : <ProposalRow words={pairSentence(t, act.names, proposal.payload as unknown as Stated, proposal.payload as unknown as SourceName, sameSource(proposal.payload as unknown as SourceName, source) ? other : source)} proposal={proposal} act={act} onTaken={() => onAnswered()} />}
      <div className="umsatz-work">
        <div className="umsatz-work__facts">
          <FactTable
            caption={t('umsatz.open.pair.title', { source: me, other: them })}
            phone={act.phone}
            columns={[{ head: '' }, { head: t('umsatz.open.col.first') }, { head: t('umsatz.open.col.last') }, { head: t('umsatz.open.col.count') }, { head: 'CHF' }]}
            rows={[...side(view.sides.other, them), ...side(view.sides.source, me), ...(view.sameNumber.events === 0 ? [] : [{ id: 'same', cells: [t('umsatz.open.pair.sameNumber', { other: them }), '', '', ...figures(view.sameNumber)] }])]}
          />
          <SharedDays caption={t('umsatz.open.shared.caption')} days={view.sharedDays.map((d) => ({ day: d.day, a: d.other, b: d.source }))} names={[them, me]} heads={[t('umsatz.open.col.sales'), t('umsatz.open.col.payments')]} phone={act.phone} />
          {ready ? warnings : null}
        </div>
        <div className="umsatz-work__answers">
          <Answers
            label={t('umsatz.open.pair.title', { source: me, other: them })}
            value={answer}
            disabled={!act.mayAnswer}
            onChange={setAnswer}
            options={[
              { value: 'mine', label: t('umsatz.open.pair.answer.payments', { source: me, other: them }), more: day },
              { value: 'theirs', label: t('umsatz.open.pair.answer.payments', { source: them, other: me }), more: day },
              {
                value: 'both',
                label: t('umsatz.open.pair.answer.both'),
                more: day,
              },
              { value: 'own', label: t('umsatz.open.pair.answer.own') },
            ]}
          />
          {refused === null ? null : <Note bad>{word(refused)}</Note>}
          {error === null || refused !== null ? null : <Note bad>{word(error)}</Note>}
          {!ready || effect === null ? null : (
            <FactTable
              caption={t('umsatz.open.effect')}
              columns={[{ head: me }, { head: t('umsatz.open.col.count') }, { head: 'CHF' }]}
              rows={[
                { id: 'pay', cells: [account, ...figures(total(effect.months.map((m) => m.payments)))] },
                ...(own.events === 0 && answer !== 'own' ? [] : [{ id: 'own', cells: [t('umsatz.open.pair.own'), ...figures(own)] }]),
                ...(own.events === 0 ? [] : [{ id: 'vat', cells: [t('umsatz.open.pair.ofVat'), '', amountIn(effect.months.reduce((n, m) => n + m.own.vatMinor, 0))] }]),
                ...(waits.events === 0 ? [] : [{ id: 'wait', cells: [t('umsatz.open.pair.waits'), ...figures(waits)] }]),
              ]}
            />
          )}
          <Take cause={cause ?? (refused === null ? null : t('umsatz.open.cause.refused'))} busy={busy || !ready} locked={!act.mayAnswer} onTake={() => void take()} />
        </div>
      </div>
    </>
  );
}

/** «Beides, nach der Nummer»: the payments no number places. Each is said on its own. */
function WaitingRows({ act, source, other, rows, onError }: { act: Act; source: SourceName; other: SourceName; rows: { eventId: string; day: string; amountMinor: number; number?: string | null }[]; onError: (e: Err | null) => void }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const links = (name: string, amountMinor: number, ids: string[]): ReactNode => <SayLinks act={act} source={source} other={other} answers={['payment_of', 'own']} name={name} amountMinor={amountMinor} ids={ids} onError={onError} />;
  const sum = total(rows.map((r) => ({ events: 1, amountMinor: r.amountMinor })));
  const every = t('umsatz.open.pair.every', { count: count(sum.events) });
  return (
    <div>
      <FactTable
        caption={t('umsatz.open.pair.waits')}
        columns={[{ head: <span className="umsatz-facts__hint">{t('umsatz.open.pair.waits')}<PageExplain of="turnoverWaits" values={{ other: act.names(other) }} help={{ label: t('umsatz.open.pair.waits'), title: t('umsatz.open.pair.waits') }} /></span> }, { head: t('umsatz.open.col.number'), text: true }, { head: 'CHF' }, { head: '' }]}
        rows={[
          ...(rows.length < 2 ? [] : [{ id: 'every', cells: [every, '', amountIn(sum.amountMinor), links(every, sum.amountMinor, rows.map((r) => r.eventId))] }]),
          ...(all ? rows : rows.slice(0, ROWS_SHOWN)).map((r) => ({ id: r.eventId, cells: [formatDate(r.day), r.number ?? '', amountIn(r.amountMinor), links(formatDate(r.day), r.amountMinor, [r.eventId])] })),
        ]}
      />
      {all || rows.length <= ROWS_SHOWN ? null : (
        <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={() => setAll(true)}>
          {t('umsatz.board.showAll', { count: rows.length })}
        </button>
      )}
    </div>
  );
}

/** What these sales are, one word for all of them: a payment of the other source, or sales of its own. */
function SayLinks({ act, source, other, answers, name, amountMinor, ids, onError, visibleName = false }: { act: Act; source: SourceName; other: SourceName; answers: readonly ('payment_of' | 'own')[]; name: string; amountMinor: number | null; ids: string[]; onError: (e: Err | null) => void; visibleName?: boolean }) {
  const { t } = useI18n();
  if (!act.mayAnswer) return null;
  const say = async (answer: 'payment_of' | 'own') => {
    const { refusal } = await act.send('answer_settlement_sale', { system: source.system, processor: source.processor, eventIds: ids, answer, ...(answer === 'own' ? {} : { of: { system: other.system, processor: other.processor } }), book: false });
    onError(refusal);
  };
  return (
    <span className="umsatz-links">
      {answers.map((a) => (
        <button key={a} type="button" className="umsatz-link" aria-label={`${name}${amountMinor === null ? '' : `, ${formatMoney(amountMinor, 'CHF')}`}: ${t(`umsatz.open.pair.one.${a}`)}`} onClick={() => void say(a)}>
          {visibleName ? `${name}: ` : ''}
          {t(`umsatz.open.pair.one.${a}`)}
        </button>
      ))}
    </span>
  );
}

// --- a sale with the number of an invoice ---------------------------------------------------------------------------

function SaleBody({ q, data, act, onAnswered, onWithdrawn, onRules }: BodyProps<Extract<Question, { kind: 'sale' }>>) {
  const { t, word } = useWords();
  const client = useClient();
  const { sale, source } = q;
  const refund = sale.kind === 'refund';
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [who, setWho] = useState<ReadonlyMap<string, string>>(new Map());
  const booking = useBooking(act);
  const at = data.sales.find((x) => sameSource(x, source));
  const clearing = <Account number={sale.clearing ?? at?.clearing ?? null} name={sale.clearingName ?? at?.clearingName ?? null} />;
  const ids = sale.documents.map((d) => d.documentId).join('|');
  useEffect(() => {
    let live = true;
    void (async () => {
      const out = new Map<string, string>();
      for (const documentId of ids.split('|')) {
        const doc = await client.call('get_document', { workspaceId: act.workspaceId, documentId });
        const contactId = isErr(doc.body) ? null : ((doc.body as unknown as { document?: { contactId?: string | null } }).document?.contactId ?? null);
        if (contactId === null) continue;
        const contact = await client.call('get_contact', { workspaceId: act.workspaceId, contactId });
        const name = isErr(contact.body) ? undefined : (contact.body as unknown as { contact?: { name?: string } }).contact?.name;
        if (name !== undefined) out.set(documentId, name);
      }
      if (live) setWho(out);
    })();
    return () => {
      live = false;
    };
  }, [client, act.workspaceId, ids]);
  const money = Math.abs(sale.amountMinor);
  const payable = sale.documents.filter((d) => d.type === (refund ? 'credit_note' : 'invoice') && d.openMinor > 0 && d.currency === 'CHF');
  const doc = payable.find((d) => `pays:${d.documentId}` === answer);
  const vat = Math.abs(sale.vatMinor ?? 0);
  const facts = (list: [ReactNode, string][]) => (
    <dl className="umsatz-effect">
      {list.map(([k, v], i) => (
        <div key={i}>
          <dt>{typeof k === 'string' ? <WholeNumbers text={k} /> : k}</dt>
          <dd className="num">{v}</dd>
        </div>
      ))}
    </dl>
  );
  const chf = (n: number) => formatMoney(n, 'CHF');
  const effect = (a: string | null, booked = false): ReactNode => {
    const open = payable[0];
    const invoice = (d: typeof open): [string, string][] => (d === undefined ? [] : [[t(refund ? 'umsatz.open.sale.credit' : 'umsatz.open.sale.invoice', { number: d.number }), t('umsatz.open.sale.staysOpen', { amount: chf(d.openMinor) })]]);
    if (a === null) return null;
    if (a.startsWith('pays')) {
      const d = payable.find((x) => `pays:${x.documentId}` === a) ?? open;
      if (d === undefined) return null;
      const pays = Math.min(money, d.openMinor);
      return facts([
        [t(refund ? 'umsatz.open.sale.credit' : 'umsatz.open.sale.invoice', { number: d.number }), pays === d.openMinor ? t(booked ? 'umsatz.open.sale.settledAll' : 'umsatz.open.sale.willSettleAll') : t(booked ? 'umsatz.open.sale.settled' : 'umsatz.open.sale.willSettle', { amount: chf(pays) })],
        [t(booked ? 'umsatz.open.sale.stillOpen' : 'umsatz.open.sale.openAfter'), chf(d.openMinor - pays)],
        ...(money > pays ? [[t('umsatz.open.sale.rest'), chf(money - pays)] as [string, string]] : []),
        [clearing, chf(sale.amountMinor)],
        [t('umsatz.open.sale.newTurnover'), t('umsatz.open.sale.none')],
      ]);
    }
    if (a === 'own') return facts([[t('umsatz.open.sale.newTurnover'), chf(sale.amountMinor < 0 ? vat - money : money - vat)], [t('umsatz.open.sale.vat'), chf(sale.amountMinor < 0 ? -vat : vat)], ...invoice(open)]);
    return facts([[clearing, t('umsatz.open.sale.until', { amount: chf(sale.amountMinor) })], ...invoice(open)]);
  };
  const send = async (more: Record<string, unknown>) => act.send('answer_settlement_sale', { system: source.system, processor: source.processor, eventIds: [sale.eventId], ...more });
  if (q.answered) {
    const a = q.said ?? '';
    const said = a.startsWith('pays') ? t(refund ? 'umsatz.open.sale.said.credit' : 'umsatz.open.sale.said.pays', { number: sale.documents.find((d) => a === `pays:${d.documentId}`)?.number ?? '' }) : t(`umsatz.open.sale.said.${a}`);
    const booked = q.toBook.events === 0 && a !== 'left_out';
    return (
      <>
        <Said sentence={said} stated={q.saidBy ?? null} />
        {effect(a, booked)}
        {error === null ? null : <Note bad>{word(error)}</Note>}
        {booking.failed}
        <After
          toBook={q.toBook.events === 0 ? [] : [{ key: 'sale', label: act.names(source), n: q.toBook }]}
          booked={booked ? { events: 1, amountMinor: sale.amountMinor } : NONE}
          locked={!act.mayAnswer}
          onBook={async () => {
            if (await booking.book(source, a.startsWith('pays') ? 'invoices' : 'sales', q.toBook, [sale.eventId])) onAnswered({ source, sale, answer: a, booked: true, by: q.saidBy ?? null });
          }}
          onUndo={
            booked
              ? null
              : async () => {
                  const { refusal } = await send({ answer: 'withdraw' });
                  setError(refusal);
                  if (refusal === null) onWithdrawn();
                }
          }
          onRules={onRules}
          undoCause={booked ? t('umsatz.open.cause.bookedSale') : null}
          rulesOf={act.names(source)}
        />
      </>
    );
  }
  const take = async () => {
    if (answer === null) return;
    setBusy(true);
    const { refusal, body } = await send(doc === undefined ? { answer, book: false } : { answer: 'pays_invoice', documentId: doc.documentId, book: false });
    setBusy(false);
    setError(refusal);
    if (refusal === null) onAnswered({ source, sale, answer, booked: false, by: (body as { said?: SaidSale['by'] }).said ?? null });
  };
  const proposal = proposalOf(q, data.proposals);
  const several = payable.length > 1;
  const title = titleOf(t, q, act.names);
  return (
    <>
      <Hint title={title} of="turnoverInvoice" />
      {proposal === null ? null : <ProposalRow words={proposal.payload.answer === 'pays_invoice' ? t('umsatz.open.sale.answer.pays') : t(`umsatz.open.sale.answer.${String(proposal.payload.answer)}`)} proposal={proposal} act={act} onTaken={() => undefined} />}
      <div className="umsatz-work">
        <div className="umsatz-work__facts">
          <FactTable
            caption={title}
            phone={act.phone}
            columns={[{ head: '' }, { head: t('umsatz.open.col.number'), text: true }, { head: t('umsatz.open.col.day') }, { head: 'CHF' }]}
            rows={[
              { id: 'sale', cells: [t(refund ? 'umsatz.open.sale.refundAt' : 'umsatz.open.sale.saleAt', { source: act.names(source) }), sale.documents[0]?.number ?? '', formatDate(sale.day), amountIn(sale.amountMinor)] },
              ...sale.documents.flatMap((d) => [
                { id: d.documentId, cells: [t(`umsatz.open.sale.${d.type === 'credit_note' ? 'creditTo' : 'invoiceTo'}${who.has(d.documentId) ? '' : 'Nobody'}`, { who: who.get(d.documentId) ?? '' }), d.number, d.issueDate === null ? '' : formatDate(d.issueDate), amountIn(d.totalMinor, d.currency)] },
                { id: `${d.documentId}:open`, cells: [t('umsatz.open.sale.openOf'), '', '', amountIn(d.openMinor, d.currency)] },
              ]),
            ]}
          />
        </div>
        <div className="umsatz-work__answers">
          <Answers
            label={title}
            value={answer}
            disabled={!act.mayAnswer}
            onChange={setAnswer}
            options={[
              ...payable.map((d) => ({ value: `pays:${d.documentId}`, label: several ? t('umsatz.open.sale.answer.paysOne', { number: d.number }) : t(refund ? 'umsatz.open.sale.answer.credit' : 'umsatz.open.sale.answer.pays') })),
              { value: 'own', label: t(refund ? 'umsatz.open.sale.answer.ownRefund' : 'umsatz.open.sale.answer.own') },
              { value: 'left_out', label: t('umsatz.open.sale.answer.left_out') },
            ]}
          />
          {effect(answer)}
          {error === null ? null : <Note bad>{word(error)}</Note>}
          <Take cause={answer === null ? t('umsatz.open.cause.choose') : null} busy={busy} locked={!act.mayAnswer} onTake={() => void take()} />
        </div>
      </div>
    </>
  );
}

/** Answered on another day, or by an agent, and not booked: nothing to ask, only the act. */
function LeftBody({ q, act, onRules }: BodyProps<Extract<Question, { kind: 'left' }>>) {
  const booking = useBooking(act);
  return (
    <>
      {booking.failed}
      <After toBook={[{ key: 'left', label: act.names(q.source), n: q.toBook }]} booked={NONE} locked={!act.mayAnswer} onBook={async () => void (await booking.book(q.source, q.toBook.what, q.toBook))} onUndo={null} onRules={onRules} rulesOf={act.names(q.source)} />
    </>
  );
}
