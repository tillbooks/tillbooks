/**
 * «Vom Agenten gebucht» (owner pick u3, 23.12.2026; `docs/ux/start-r2-frame.md` §5 row 3): one row in the shape of the
 * Einrichten row with what the agent booked WITHOUT a yes (`agent_booked`): how many, how much, what needs a look.
 * It opens below itself; every line opens to its accounts, its text and its receipt.
 *
 * NOTHING BOOKED, NO ROW. The same when the read is refused or fails: the journal holds every booking either way, and
 * a row that cannot say what happened says nothing.
 *
 * TAKING BACK is `undo_bookings`, by reversal. A line taken back stays, struck through, and opens its entry; there is no
 * «book again» (see `undoBookings.ts`). «Rückgängig» on the row takes back every booking that can go this way. One that
 * another page owns (a payment, a run) opens instead: it is taken back there.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { entryHref } from '../../lib/addresses';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatDate, useI18n } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { CAP, useCan } from '../../lib/capabilities';
import { bookDayOf, bookTimeZone, bookToday, addDays } from '../../lib/bookDay';
import { SignedAmount } from '../../components/SignedAmount';
import { ActionFeedback } from '../../components/ActionFeedback';
import { BelegPreview, type BelegPreviewFile } from '../../components/BelegPreview';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';
import { IconButton } from '../../components/IconButton';
import { Tooltip } from '../../components/Tooltip';
import { AgentMarkGlyph, ChevronDownGlyph, ChevronRightGlyph, UndoGlyph, WarnTriangleGlyph } from '../../components/icons';
import { refusalText } from '../../components/states';
import { ATTENTION_CHANGED_EVENT, ATTENTION_REFRESH_MS, announceAttentionChanged } from '../Attention/attentionSummary';
import { noteVisit, sinceInstant, type BookedSince } from './agentBookedSince';
import { shortDate } from './listDate';
import '../Einrichten/EinrichtenRow.css';
import './AgentBookedRow.css';

/** Lines shown before «n weitere zeigen». */
export const ROWS_SHOWN = 6;

interface Line {
  number: string;
  name: string;
  debitMinor: number;
  creditMinor: number;
}

export interface Booking {
  entryIds: string[];
  bankTxnId: string | null;
  date: string;
  party: string | null;
  text: string | null;
  accounts: { number: string; name: string }[];
  amountMinor: number;
  moved: 'in' | 'out' | null;
  look: ({ code: 'flagged'; text: string | null } | { code: 'no_receipt' })[];
  /** Null: the agent's act was itself a reversal. */
  wayBack: string | null;
  lines: Line[];
}

interface Booked {
  currency: string;
  complete: boolean;
  bookings: Booking[];
  count: number;
}

/** The answer, or null when it is no list of bookings. */
export function parseBooked(body: unknown): Booked | null {
  const b = body as Partial<Booked> | null;
  if (b === null || typeof b !== 'object' || !Array.isArray(b.bookings) || typeof b.currency !== 'string') return null;
  const bookings = b.bookings.filter((row) => Array.isArray(row.entryIds) && row.entryIds.length > 0 && typeof row.amountMinor === 'number');
  return { currency: b.currency, complete: b.complete !== false, bookings, count: typeof b.count === 'number' ? b.count : bookings.length };
}

const keyOf = (b: Booking): string => b.entryIds[0] ?? '';
const canGoBack = (b: Booking): boolean => b.wayBack === 'reverse_entry' || b.wayBack === 'reopen_bank_line';
const nameOf = (b: Booking): string => b.party ?? b.text ?? b.accounts[0]?.name ?? '';

type SortKey = 'date' | 'party' | 'amount';

export function sortBookings(rows: readonly Booking[], sort: SortKey | null): Booking[] {
  const looks = (b: Booking): number => (b.look.length > 0 ? 0 : 1);
  // The engine answers the newest first, and a stable sort keeps that order inside each half.
  if (sort === null) return [...rows].sort((a, b) => looks(a) - looks(b));
  if (sort === 'date') return [...rows].sort((a, b) => b.date.localeCompare(a.date));
  if (sort === 'party') return [...rows].sort((a, b) => nameOf(a).localeCompare(nameOf(b), 'de'));
  return [...rows].sort((a, b) => Math.abs(b.amountMinor) - Math.abs(a.amountMinor));
}

/** A line keeps its place while the page is open: taken back or looked at, it never jumps. New ones join where they sort. */
export function placesWith(places: readonly string[], now: readonly string[]): string[] {
  const out = [...places];
  now.forEach((key, i) => {
    if (!out.includes(key)) out.splice(i === 0 ? 0 : out.indexOf(now[i - 1] as string) + 1, 0, key);
  });
  return out;
}

/** What the lines add up to, each with its sign: money in and out nets. Null where money moved in some and not in others, one figure would then say nothing. */
export function netOf(rows: readonly Booking[]): number | null {
  const moving = rows.filter((b) => b.moved !== null).length;
  return moving > 0 && moving < rows.length ? null : rows.reduce((sum, b) => sum + b.amountMinor, 0);
}

type T = ReturnType<typeof useI18n>['t'];


function sinceText(t: T, since: string): string {
  const time = new Intl.DateTimeFormat('de-CH', { timeZone: bookTimeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(since));
  const day = bookDayOf(since);
  const today = bookToday();
  const at = time === '00:00' ? '' : time;
  if (day === today) return t('dashboard.agentBooked.since.today', { time: at }).trim();
  if (day === addDays(today, -1)) return t('dashboard.agentBooked.since.yesterday', { time: at }).trim();
  return t('dashboard.agentBooked.since.date', { date: shortDate(formatDate(day)), time: at }).trim();
}

interface ItemAnswer {
  entryId?: string;
  ok: boolean;
  result?: { drafted?: boolean; entryIds?: string[] };
  refusal?: Err;
}

function itemsOf(body: unknown): ItemAnswer[] {
  const raw = (body as { items?: unknown }).items;
  return Array.isArray(raw) ? (raw as ItemAnswer[]) : [];
}

export function AgentBookedRow({ workspaceId }: { workspaceId: string }) {
  const [shown] = usePref<string>('overview.agent_booked_row');
  const [choice] = usePref<string>('overview.agent_booked_since');
  const [undoing] = usePref<string>('overview.agent_booked_undo');
  if (shown === 'hidden') return null;
  return <Row key={choice} workspaceId={workspaceId} choice={choice as BookedSince} asks={undoing !== 'at_once'} />;
}

function Row({ workspaceId, choice, asks }: { workspaceId: string; choice: BookedSince; asks: boolean }) {
  const { t } = useI18n();
  const client = useClient();
  const holdsPost = useCan(CAP.post);
  const holdsCancel = useCan(CAP.cancelBookings);
  const mayUndo = holdsPost && holdsCancel;
  const mayReview = useCan('review');
  const [since] = useState(() => sinceInstant(choice, noteVisit(workspaceId)));
  const [data, setData] = useState<Booked | null>(null);
  /** Taken back here: the booking as it stood, so its line stays while the page is open. */
  const [gone, setGone] = useState<ReadonlyMap<string, Booking>>(new Map());
  /** Taken back by «Rückgängig» on the row: how many it says. */
  const [batch, setBatch] = useState<readonly string[]>([]);
  const [fine, setFine] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [places, setPlaces] = useState<readonly string[]>([]);
  const [line, setLine] = useState<string | null>(null);
  const [sort, setSort] = useState<SortKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  /** The refusal was the locked period: the message opens it. */
  const [locked, setLocked] = useState(false);
  const [asking, setAsking] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    let body: unknown;
    try {
      body = (await client.call('agent_booked', { workspaceId, since })).body;
    } catch {
      return;
    }
    if (mine !== seq.current) return;
    if (isErr(body as Err)) return;
    const next = parseBooked(body);
    setData(next);
    if (next !== null) setPlaces((cur) => placesWith(cur, sortBookings(next.bookings, null).map(keyOf)));
  }, [client, workspaceId, since]);

  useEffect(() => {
    void load();
    const again = (): void => void load();
    const seen = (): void => {
      if (document.visibilityState !== 'hidden') noteVisit(workspaceId);
    };
    const timer = window.setInterval(seen, ATTENTION_REFRESH_MS);
    window.addEventListener(ATTENTION_CHANGED_EVENT, again);
    return () => {
      seq.current += 1;
      window.clearInterval(timer);
      window.removeEventListener(ATTENTION_CHANGED_EVENT, again);
    };
  }, [load, workspaceId]);

  const standing = useMemo(() => (data?.bookings ?? []).filter((b) => !gone.has(keyOf(b))), [data, gone]);
  const rows = useMemo(() => {
    const at = new Map(places.map((key, i) => [key, i]));
    const all = [...standing, ...gone.values()].sort((a, b) => (at.get(keyOf(a)) ?? 0) - (at.get(keyOf(b)) ?? 0));
    return sort === null ? all : sortBookings(all, sort);
  }, [standing, gone, places, sort]);
  if (data === null || (standing.length === 0 && gone.size === 0)) return null;

  const looking = (b: Booking): boolean => b.look.length > 0 && !fine.has(keyOf(b)) && !gone.has(keyOf(b));
  const count = data.complete ? standing.length : data.count;
  const lookCount = standing.filter(looking).length;
  const net = netOf(standing);
  const back = standing.filter(canGoBack);

  const run = async (of: readonly Booking[]): Promise<ReadonlySet<string>> => {
    setBusy(true);
    setRefused(null);
    setLocked(false);
    let body: unknown;
    try {
      body = (await client.call('undo_bookings', { workspaceId, entryIds: of.map(keyOf) })).body;
    } catch {
      body = { ok: false, error: 'network' } as Err;
    }
    setBusy(false);
    if (isErr(body as Err)) {
      setRefused(refusalText(t, body as Err));
      setLocked((body as Err).error === 'period_locked');
      return new Set();
    }
    const items = itemsOf(body);
    const went = of.filter((b) => items.some((i) => i.entryId === keyOf(b) && i.ok && i.result?.drafted !== true));
    const kept = of.filter((b) => !went.includes(b));
    if (kept.length > 0) {
      const first = items.find((i) => i.entryId === keyOf(kept[0] as Booking));
      const reason = first?.refusal !== undefined ? refusalText(t, first.refusal) : first?.result?.drafted === true ? t('dashboard.agentBooked.drafted') : '';
      setLocked(first?.refusal?.error === 'period_locked');
      setRefused(t('dashboard.agentBooked.kept', { names: [...new Set(kept.map(nameOf))].slice(0, 3).join(', '), reason }).trim());
    }
    return new Set(went.map(keyOf));
  };

  const undo = async (of: readonly Booking[], asBatch: boolean): Promise<void> => {
    if (busy || of.length === 0) return;
    const went = await run(of);
    if (went.size === 0) return;
    setGone((cur) => new Map([...cur, ...of.filter((b) => went.has(keyOf(b))).map((b) => [keyOf(b), b] as const)]));
    if (asBatch) {
      setBatch([...went]);
      setOpen(false);
    }
    announceAttentionChanged();
  };

  const signOff = async (b: Booking): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setRefused(null);
    setLocked(false);
    // One key per press: signed off, flagged again and signed off again is a new event, never a replay of the first.
    const press = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    for (const entryId of b.entryIds) {
      let body: unknown;
      try {
        body = (await client.call('approve_entry', { workspaceId, entryId, idempotencyKey: `approve_entry:${workspaceId}:${entryId}:${press}` })).body;
      } catch {
        body = { ok: false, error: 'network' } as Err;
      }
      if (isErr(body as Err)) {
        setBusy(false);
        setRefused(refusalText(t, body as Err));
        return;
      }
    }
    setBusy(false);
    setFine((cur) => new Set(cur).add(keyOf(b)));
    announceAttentionChanged();
  };

  const shownRows = all ? rows : rows.slice(0, ROWS_SHOWN);
  // With nothing left standing, the lines taken back one by one before count too.
  const undone = batch.length > 0 && standing.length === 0 ? [...gone.values()] : batch.map((key) => gone.get(key)).filter((b): b is Booking => b !== undefined);
  const undoneNet = netOf(undone);
  const head = (key: SortKey, name: string, className = '') => (
    <button type="button" className={`agent-booked__sort ${className}`.trim()} aria-pressed={sort === key} aria-label={t('dashboard.agentBooked.sortBy', { name })} onClick={() => setSort((cur) => (cur === key ? null : key))}>
      {name}
    </button>
  );

  return (
    <div className="agent-booked" data-testid="agent-booked" aria-busy={busy ? true : undefined}>
      {undone.length > 0 && (
        <div className="ein-row agent-booked__row" role="status">
          <UndoGlyph size={16} className="agent-booked__mark" aria-hidden="true" />
          <span className="ein-row-name">{t(`dashboard.agentBooked.undoneAll.${undone.length === 1 ? 'one' : 'other'}`, { count: undone.length })}</span>
          {undoneNet !== null && (
            <span className="ein-row-count">
              <SignedAmount minor={undoneNet} currency={data.currency} plus={false} spaced cls="agent-booked__sum" />
            </span>
          )}
          {/* Their bank lines wait again: the way to book them another way. */}
          {undone.some((b) => b.bankTxnId !== null) && (
            <Link to="/bank" className="btn btn--ghost btn--sm agent-booked__all">
              {t('dashboard.agentBooked.toBank')}
            </Link>
          )}
        </div>
      )}
      {(standing.length > 0 || undone.length === 0) && (
        <div className="ein-row agent-booked__row">
          <button type="button" className="agent-booked__open" aria-expanded={open} onClick={() => setOpen((cur) => !cur)}>
            <AgentMarkGlyph size={16} className="agent-booked__mark" aria-hidden="true" />
            <span className="ein-row-name">{t('dashboard.agentBooked.title')}</span>
            <span className="ein-row-count">
              {t(`dashboard.agentBooked.count.${count === 1 ? 'one' : 'other'}`, { count })}
              {data.complete && net !== null && (
                <>
                  {' · '}
                  <SignedAmount minor={net} currency={data.currency} plus={false} spaced cls="agent-booked__sum" />
                </>
              )}
              {' · '}
              <span className="agent-booked__since">{sinceText(t, since)}</span>
            </span>
            {lookCount > 0 && (
              <span className="agent-booked__look" title={`${lookCount} ${t('dashboard.agentBooked.look')}`}>
                <WarnTriangleGlyph size={16} aria-hidden="true" />
                <span>
                  {lookCount} <span className="agent-booked__lookword">{t('dashboard.agentBooked.look')}</span>
                </span>
              </span>
            )}
          </button>
          {mayUndo && data.complete && back.length > 0 && (
            <Tooltip content={t(`dashboard.agentBooked.undoAllTip.${back.length === standing.length ? 'all' : 'some'}`, { count: back.length })}>
              <button type="button" className="btn btn--ghost btn--sm agent-booked__all" data-agent-booked-undo="" disabled={busy} onClick={() => (asks && back.length > 1 ? setAsking(true) : void undo(back, true))}>
                <UndoGlyph size={16} aria-hidden="true" />
                <span className="agent-booked__word">{t('dashboard.agentBooked.undoAll')}</span>
              </button>
            </Tooltip>
          )}
          <span className="agent-booked__chev" aria-hidden="true">
            {open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
          </span>
        </div>
      )}
      {asking && (
        <ConfirmDialog
          message={t(`dashboard.agentBooked.ask.${back.length === standing.length ? 'all' : 'some'}`, { count: back.length, rest: standing.length - back.length })}
          confirmLabel={t('dashboard.agentBooked.askYes')}
          onConfirm={() => {
            setAsking(false);
            void undo(back, true);
          }}
          onCancel={() => setAsking(false)}
        />
      )}
      {refused !== null && (
        <ActionFeedback
          tone="error"
          message={refused}
          act={
            locked ? (
              <Link to="/periods" className="btn btn--secondary btn--sm">
                {t('dashboard.agentBooked.openPeriods')}
              </Link>
            ) : undefined
          }
          onDismiss={() => setRefused(null)}
          dismissLabel={t('dashboard.agentBooked.dismiss')}
        />
      )}
      {open && standing.length + gone.size > 0 && (
        <div className="agent-booked__panel">
          <div className="agent-booked__line agent-booked__head">
            {head('date', t('dashboard.agentBooked.col.date'))}
            {head('party', t('dashboard.agentBooked.col.party'))}
            <span>{t('dashboard.agentBooked.col.text')}</span>
            <span>{t('dashboard.agentBooked.col.account')}</span>
            {head('amount', data.currency, 'agent-booked__sort--amount')}
          </div>
          <ul className="agent-booked__list" aria-label={t('dashboard.agentBooked.list')}>
            {shownRows.map((b) => (
              <BookedLine
                key={keyOf(b)}
                booking={b}
                currency={data.currency}
                workspaceId={workspaceId}
                off={gone.has(keyOf(b))}
                looking={looking(b)}
                open={line === keyOf(b)}
                busy={busy}
                mayUndo={mayUndo}
                mayReview={mayReview}
                onOpen={() => setLine((cur) => (cur === keyOf(b) ? null : keyOf(b)))}
                onFine={() => void signOff(b)}
                onUndo={() => void undo([b], false)}
              />
            ))}
          </ul>
          {rows.length > shownRows.length && (
            <button type="button" className="agent-booked__more" onClick={() => setAll(true)}>
              {t('dashboard.agentBooked.more', { count: rows.length - shownRows.length })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface BookedLineProps {
  booking: Booking;
  currency: string;
  workspaceId: string;
  off: boolean;
  looking: boolean;
  open: boolean;
  busy: boolean;
  mayUndo: boolean;
  mayReview: boolean;
  onOpen: () => void;
  onFine: () => void;
  onUndo: () => void;
}

function BookedLine({ booking, currency, workspaceId, off, looking, open, busy, mayUndo, mayReview, onOpen, onFine, onUndo }: BookedLineProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const name = nameOf(booking);
  const [first] = booking.accounts;
  const account = first === undefined ? '' : `${first.number} ${first.name}`;
  const accounts = booking.accounts.length > 1 ? t('dashboard.agentBooked.moreAccounts', { name: account, count: booking.accounts.length - 1 }) : account;
  const [look] = booking.look;
  const why = look === undefined ? '' : look.code === 'flagged' ? (look.text ?? t('dashboard.agentBooked.flagged')) : t('dashboard.agentBooked.noReceipt');
  const say = off ? (
    t('dashboard.agentBooked.undone')
  ) : looking && look !== undefined ? (
    <span className="agent-booked__why">
      <WarnTriangleGlyph size={16} aria-hidden="true" />
      {why}
    </span>
  ) : (
    // Without a recipient the booking is named by its text, and says it once.
    (booking.party === null ? '' : (booking.text ?? ''))
  );
  const date = shortDate(formatDate(booking.date));
  const entry = entryHref(keyOf(booking));
  return (
    <li className="agent-booked__item">
      {/* The name is the control; a click anywhere on the line is its pointer shortcut. */}
      <div
        className={`agent-booked__line${off ? ' agent-booked__line--off' : ''}${open ? ' agent-booked__line--open' : ''}`}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest('button, a') === null) onOpen();
        }}
      >
        <span className="agent-booked__date">{date}</span>
        <button type="button" className="agent-booked__name" title={name} aria-expanded={open} onClick={onOpen}>
          {name}
        </button>
        <span className="agent-booked__text" title={off ? undefined : looking ? why : booking.party !== null ? (booking.text ?? undefined) : undefined}>
          {say}
        </span>
        <span className="agent-booked__account" title={accounts}>
          {accounts}
        </span>
        <SignedAmount minor={booking.amountMinor} currency={currency} showCurrency={false} plus={false} cls="agent-booked__amount" />
        <span className="agent-booked__acts">
          {looking && mayReview && <IconButton icon="done" small name={t('dashboard.agentBooked.fine')} context={name} aria-disabled={busy ? true : undefined} onClick={onFine} />}
          {canGoBack(booking) && !off ? (
            mayUndo && <IconButton icon="undo" small context={name} aria-disabled={busy ? true : undefined} onClick={onUndo} />
          ) : (
            <IconButton icon="open" small name={t('dashboard.agentBooked.openEntry')} context={off ? name : t(booking.wayBack === null ? 'dashboard.agentBooked.isReversal' : 'dashboard.agentBooked.ownPlace')} onClick={() => navigate(entry)} />
          )}
        </span>
        <span className="agent-booked__sub">
          {[date, say, accounts].filter((part) => part !== '').map((part, i) => (
            <Fragment key={i}>
              {i > 0 && ' · '}
              {part}
            </Fragment>
          ))}
        </span>
      </div>
      {open && <BookedDetail booking={booking} workspaceId={workspaceId} looking={looking} entry={entry} />}
    </li>
  );
}

function BookedDetail({ booking, workspaceId, looking, entry }: { booking: Booking; workspaceId: string; looking: boolean; entry: string }) {
  const { t } = useI18n();
  const client = useClient();
  const [files, setFiles] = useState<BelegPreviewFile[]>([]);
  const [showing, setShowing] = useState(false);
  const from = JSON.stringify([...booking.entryIds.map((id) => ['journal_entry', id]), ...(booking.bankTxnId === null ? [] : [['bank_txn', booking.bankTxnId]])]);
  useEffect(() => {
    let live = true;
    const places = JSON.parse(from) as [string, string][];
    void Promise.all(places.map(([entityKind, entityId]) => client.call('files_list_linked', { workspaceId, entityKind, entityId }).catch(() => null))).then((answers) => {
      if (!live) return;
      const found = new Map<string, BelegPreviewFile>();
      for (const answer of answers) {
        // A seat that may not read files sees none: the line above already says when the receipt is missing.
        if (answer === null || isErr(answer.body)) continue;
        for (const f of (answer.body as unknown as { files?: { id: string; filename?: string }[] }).files ?? []) found.set(f.id, { fileId: f.id, filename: f.filename ?? '' });
      }
      setFiles([...found.values()]);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, from]);
  const side = (minorOf: (l: Line) => number) => [...new Set(booking.lines.filter((l) => minorOf(l) !== 0).map((l) => `${l.number} ${l.name}`))].join(', ');
  return (
    <div className="agent-booked__detail">
      {/* What the line above says already is not said again: the first reason, and the text where it stands there. */}
      {looking && booking.look.slice(1).map((l) => <div key={l.code}>{l.code === 'flagged' ? (l.text ?? t('dashboard.agentBooked.flagged')) : t('dashboard.agentBooked.noReceipt')}</div>)}
      <dl>
        <dt>{t('dashboard.agentBooked.debit')}</dt>
        <dd>{side((l) => l.debitMinor)}</dd>
        <dt>{t('dashboard.agentBooked.credit')}</dt>
        <dd>{side((l) => l.creditMinor)}</dd>
        {looking && booking.text !== null && booking.party !== null && (
          <>
            <dt>{t('dashboard.agentBooked.text')}</dt>
            <dd>{booking.text}</dd>
          </>
        )}
        {files.length > 0 && (
          <>
            <dt>{t('dashboard.agentBooked.receipt')}</dt>
            <dd>
              <button type="button" className="agent-booked__file" aria-expanded={showing} onClick={() => setShowing((cur) => !cur)}>
                {files.map((f) => f.filename).join(', ')}
              </button>
            </dd>
          </>
        )}
      </dl>
      {showing && files.length > 0 && <BelegPreview workspaceId={workspaceId} files={files} compact bare />}
      <Link className="agent-booked__entry" to={entry}>
        {t('dashboard.agentBooked.openEntry')}
      </Link>
    </div>
  );
}
