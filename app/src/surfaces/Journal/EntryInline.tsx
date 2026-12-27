/**
 * The opened booking: below its row (or in the panel on the right), only what the row cannot say. Its lines with the
 * accounts named once, where it came from, its notes, who booked it and when; beside it the receipt and what can be
 * done. Correcting is reversing: a booking another record owns names that record instead of a button that is refused.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { BelegPreview, type BelegPreviewFile } from '../../components/BelegPreview';
import { DateField } from '../../components/DateField';
import { FileDrop } from '../../components/FileDrop';
import { FloatingCard } from '../../components/FloatingCard';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Tooltip } from '../../components/Tooltip';
import { ClockGlyph, ExchangeGlyph, PercentGlyph, VOCABULARY } from '../../components/icons';
import { ErrorBanner, Skeleton } from '../../components/states';
import { useSeatNames } from '../../app/useSeatNames';
import { formatDate, useT } from '../../i18n';
import { bookDayOf, bookToday } from '../../lib/bookDay';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { receiptFilesAt } from '../../lib/receipt-places';
import { displayRateBp } from '../../lib/vatRates';
import { usePartnerChoices } from '../Konzern/usePartnerChoices';
import { bookingWarnings } from './bookingWarnings';
import { isVatAccount } from './composerPayload';
import { migrationHoldStep, closingAddressOf, ownedByWording, storedLine } from './EntryDrawer';
import { EntryNotes, hasUnsavedNote, whoSaid } from './EntryNotes';
import { fxDisclosureOf, newIdempotencyKey } from './money';
import { ReversalGlyph } from './glyphs';
import { useDismiss } from './useDismiss';
import { clock, entryWords, figure } from './words';
import type { Account, CostCenter, EntryLine, EntryNote, JournalEntry, ReversalOwner, TaxCode } from './types';

const OpenGlyph = VOCABULARY.open.glyph;
const RECEIPT_TYPES = 'application/pdf,image/*';

/** The chart, the VAT codes and the cost centres, read once for the page: an opened booking names them. */
export interface JournalRefs {
  readonly accounts: ReadonlyMap<string, Account>;
  readonly codes: ReadonlyMap<string, TaxCode>;
  readonly costCenters: ReadonlyMap<string, CostCenter>;
}
/** Archived ones too: an old booking keeps its names. Without the chart no line could be read, so its failure is said. */
export function useJournalRefs(workspaceId: string | null, openId: string | null): [refs: JournalRefs | Err | null, again: () => void] {
  const client = useClient();
  const [refs, setRefs] = useState<JournalRefs | Err | null>(null);
  const [nonce, setNonce] = useState(0);
  const again = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    if (openId === null || workspaceId === null || (refs !== null && !('error' in refs))) return undefined;
    let live = true;
    void Promise.all((['list_accounts', 'vat_codes', 'list_cost_centers'] as const).map((verb) => client.call(verb, { workspaceId, includeArchived: true }))).then((answers) => {
      if (!live) return;
      const chart = answers[0]?.body;
      if (chart !== undefined && isErr(chart)) {
        setRefs(chart);
        return;
      }
      const rows = <T,>(i: number, key: string): readonly T[] => {
        const body = answers[i]?.body as unknown as Record<string, unknown> | undefined;
        const list = body === undefined || body.ok !== true ? undefined : body[key];
        return Array.isArray(list) ? (list as T[]) : [];
      };
      setRefs({
        accounts: new Map(rows<Account>(0, 'accounts').map((a) => [a.id, a])),
        codes: new Map(rows<TaxCode>(1, 'taxCodes').map((c) => [c.code, c])),
        costCenters: new Map(rows<CostCenter>(2, 'costCenters').map((c) => [c.id, c])),
      });
    });
    return () => {
      live = false;
    };
    // A failure is asked again with the next booking that opens, not in a loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, openId, nonce]);
  return [refs, again];
}

interface Opened {
  readonly draftVersion?: string | null;
  readonly entry: JournalEntry;
  readonly lines: readonly EntryLine[];
  readonly notes: readonly EntryNote[];
  readonly reversalOwner: ReversalOwner | null;
  readonly receiptRecords: readonly { kind: string; id: string }[];
}

/** One act at a time: `setBusy(true)` answers false where one is under way, also to a second press before the button greys out. */
function useBusy(): [boolean, (on: boolean) => boolean] {
  const held = useRef(false);
  const [busy, show] = useState(false);
  const set = useCallback((on: boolean): boolean => {
    if (on && held.current) return false;
    held.current = on;
    show(on);
    return true;
  }, []);
  return [busy, set];
}

/** What posting a draft books: two answers that agree here book the same thing. */
const bookedAs = ({ entry, lines }: Opened): string => JSON.stringify([entry.status, entry.date, entry.ref, entry.description, lines.map(storedLine)]);

export interface EntryInlineProps {
  workspaceId: string;
  /** The row it opened from: it carries what the list already knows (its source, its other half, its receipt). */
  row: JournalEntry;
  /** Read the chart again after it failed. */
  onReadRefs: () => void;
  refs: JournalRefs | Err | null;
  /** In the panel on the right: the row's words and a close button head it. */
  panel: boolean;
  phone: boolean;
  canPost: boolean;
  /** Counts up after a receipt was attached: the files are read again. */
  receiptNonce: number;
  onAttach: ((file: File) => void) | null;
  onJump: (entryId: string) => void;
  onEdit: () => void;
  onClose: () => void;
  /** Something was written: say it and read the list again. `at` is the booking to stand on. */
  onWritten: (said: string, at: string | null, undo?: () => void) => void;
}

export function EntryInline({ workspaceId, row, refs, onReadRefs, panel, phone, canPost, receiptNonce, onAttach, onJump, onEdit, onClose, onWritten }: EntryInlineProps) {
  const t = useT();
  const client = useClient();
  const { can } = useCapabilities();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [failed, setFailed] = useState<Err | null>(null);
  const [refused, setRefused] = useState<Err | null>(null);
  const [busy, setBusy] = useBusy();
  const [changed, setChanged] = useState(false);
  const [writing, setWriting] = useState(() => hasUnsavedNote(workspaceId, row.id));
  const draft = row.status !== 'posted';
  const words = entryWords(t, row);

  const reads = useRef(0);
  const load = useCallback(async () => {
    reads.current += 1;
    const mine = reads.current;
    setFailed(null);
    const { body } = await client.call('get_entry', { workspaceId, entryId: row.id });
    if (mine !== reads.current) return;
    if (isErr(body)) {
      setFailed(body);
      return;
    }
    setOpened(body as unknown as Opened);
  }, [client, workspaceId, row.id]);
  // C3: the conversation this booking came from, where the trace holds one. Its absence costs the link and nothing else.
  const [session, setSession] = useState<string | null>(null);
  useEffect(() => {
    if (draft) return undefined;
    let live = true;
    void client.call('list_agent_sessions', { workspaceId, entityRef: row.id }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const first = (body.sessions as readonly { sessionId?: unknown }[] | undefined)?.[0]?.sessionId;
      setSession(typeof first === 'string' ? first : null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, row.id, draft]);
  // The list was read again (a draft edited, a booking reversed): what stands below its row is read again with it.
  useEffect(() => {
    void load();
  }, [load, row]);

  /** Somebody saved the draft since: what it holds now is shown and nothing was written. */
  const shownAgain = (refusal: Err): boolean => {
    if (refusal.error !== 'draft_changed') return false;
    setChanged(true);
    void load();
    return true;
  };
  // One key for this press of Buchen and its repetitions: the same draft is never booked twice.
  const saidPosted = (number: string | null | undefined): string => (number === null || number === undefined ? t('journal.said.posted') : t('journal.said.postedAs', { number }));
  const postKey = useRef(newIdempotencyKey());
  const post = async () => {
    if (opened === null || !setBusy(true)) return;
    setRefused(null);
    // What is booked is what stands on screen: a draft changed since (another window, an agent) is shown first, not booked.
    const now = await client.call('get_entry', { workspaceId, entryId: row.id });
    if (isErr(now.body)) {
      setBusy(false);
      setRefused(now.body);
      return;
    }
    const fresh = now.body as unknown as Opened;
    if (fresh.entry.status === 'posted') {
      // Already booked: the answer to the last press got lost, or somebody else was quicker. Said as what it is.
      onWritten(saidPosted(fresh.entry.number), row.id);
      return;
    }
    if (bookedAs(fresh) !== bookedAs(opened)) {
      setBusy(false);
      setOpened(fresh);
      setChanged(true);
      return;
    }
    setChanged(false);
    const { entry, lines } = opened;
    const { body } = await client.call('post_entry', {
      workspaceId,
      entryId: entry.id,
      // The engine refuses it where somebody saved the draft since that read.
      ...(typeof fresh.draftVersion === 'string' ? { draftVersion: fresh.draftVersion } : {}),
      date: entry.date,
      lines: lines.map(storedLine),
      source: 'manual',
      ...(entry.ref !== null && entry.ref !== '' ? { ref: entry.ref } : {}),
      ...(entry.description !== null && entry.description !== '' ? { description: entry.description } : {}),
      idempotencyKey: postKey.current,
    });
    if (isErr(body)) {
      setBusy(false);
      if (!shownAgain(body)) setRefused(body);
      return;
    }
    const read = await client.call('get_entry', { workspaceId, entryId: entry.id });
    const number = isErr(read.body) ? null : (read.body as unknown as Opened).entry.number;
    onWritten([saidPosted(number), bookingWarnings(body, t)].filter(Boolean).join('. '), entry.id);
  };
  const remove = async () => {
    if (opened === null || !setBusy(true)) return;
    setRefused(null);
    const { entry, lines } = opened;
    const { body } = await client.call('delete_draft', { workspaceId, entryId: entry.id, ...(typeof opened.draftVersion === 'string' ? { draftVersion: opened.draftVersion } : {}), idempotencyKey: newIdempotencyKey() });
    if (isErr(body)) {
      setBusy(false);
      if (!shownAgain(body)) setRefused(body);
      return;
    }
    const again = {
      workspaceId,
      date: entry.date,
      lines: lines.map(storedLine),
      ...(entry.ref !== null && entry.ref !== '' ? { ref: entry.ref } : {}),
      ...(entry.description !== null && entry.description !== '' ? { description: entry.description } : {}),
      idempotencyKey: newIdempotencyKey(),
    };
    // Its receipts stay filed under the deleted draft; they come back with it (use-receipt-after-draft).
    const bringBack = async (): Promise<[string, string | null]> => {
      const { body: saved } = await client.call('save_draft', again);
      if (isErr(saved)) return [t('journal.said.failed'), null];
      const id = (saved as unknown as { entryId: string }).entryId;
      const { body: held } = await client.call('files_list_linked', { workspaceId, entityKind: 'journal_entry', entityId: entry.id });
      const files = isErr(held) ? [] : ((held as unknown as { files?: { id: string }[] }).files ?? []);
      // Fewer than the row had: a read that failed, or a file somebody linked elsewhere in the meantime.
      let lost = files.length < (row.receipt?.count ?? 0);
      for (const file of files) {
        const { body: linked } = await client.call('files_link', { workspaceId, fileId: file.id, entityKind: 'journal_entry', entityId: id, idempotencyKey: newIdempotencyKey() });
        lost ||= isErr(linked);
      }
      return [t(lost ? 'journal.said.draftBackBare' : 'journal.said.draftBack'), id];
    };
    onWritten(t('journal.said.draftDeleted'), null, () => {
      void bringBack().then(([said, at]) => onWritten(said, at));
    });
  };

  const tools = (
    <div className="jl-tools">
      {draft ? (
        canPost && (
          <>
            <IconButton icon="edit" small context="" onClick={onEdit} />
            <OverflowMenu label={t('journal.more')} items={[{ key: 'delete', label: t('journal.deleteDraft'), danger: true, disabled: opened === null || busy, onSelect: () => void remove() }]} />
            <button type="button" className="btn btn--accent btn--sm" data-money-commit="post_entry" disabled={opened === null || busy} onClick={() => void post()}>
              {t('entry.post')}
            </button>
          </>
        )
      ) : (
        <>
          {can(CAP.review) && <IconButton icon="comment" small context="" onClick={() => setWriting(true)} />}
          {canPost && <Reverse workspaceId={workspaceId} row={row} owner={opened?.reversalOwner ?? null} ready={opened !== null} onWritten={onWritten} />}
        </>
      )}
      {panel && <IconButton icon="close" small context="" onClick={onClose} />}
    </div>
  );

  const body: ReactNode =
    failed !== null ? (
      <ErrorBanner error={failed} onRetry={() => void load()} />
    ) : refs !== null && 'error' in refs ? (
      <ErrorBanner error={refs} onRetry={onReadRefs} />
    ) : opened === null || refs === null ? (
      <Skeleton rows={2} />
    ) : (
      <>
        <Legs workspaceId={workspaceId} lines={opened.lines} date={opened.entry.date} refs={refs} phone={phone} />
        <div className="jl-facts">
          <Facts row={row} lines={opened.lines} onJump={onJump} />
          {!draft && <EntryNotes workspaceId={workspaceId} entryId={row.id} notes={opened.notes} writing={writing} onWriting={setWriting} onAdded={(note) => {
            setOpened((held) => (held === null ? held : { ...held, notes: [...held.notes.filter((n) => n.id !== note.id), note] }));
            onWritten(t('journal.said.noted'), row.id);
          }} />}
          {!draft && <BookedBy entry={opened.entry} session={session} />}
        </div>
        {changed && <p role="alert">{t('journal.said.changed')}</p>}
        {refused !== null && <Refusal error={refused} onEdit={draft && canPost ? onEdit : null} />}
      </>
    );

  const receipt = <Receipt workspaceId={workspaceId} row={row} records={opened?.receiptRecords ?? null} nonce={receiptNonce} canRead={can(CAP.readMasterData) && can(CAP.readFileContent)} onAttach={onAttach} />;
  if (panel) {
    return (
      <aside className="jl-panel" aria-label={words}>
        <div className="jl-panel__head">
          <span className="jl-cut" title={words}>
            {row.number !== null && row.number !== undefined && <span className="jl-dim t-num">{row.number} </span>}
            {words}
          </span>
          {tools}
        </div>
        <div className="jl-open__body">{body}</div>
        {receipt}
      </aside>
    );
  }
  return (
    <div className="jl-open" role="region" aria-label={words}>
      <div className="jl-open__body">{body}</div>
      <div className="jl-open__side">
        {tools}
        {receipt}
      </div>
    </div>
  );
}

/** The lines. An account is named where it first stands; the MWST column only where a line has any. */
function Legs({ workspaceId, lines, date, refs, phone }: { workspaceId: string; lines: readonly EntryLine[]; date: string; refs: JournalRefs; phone: boolean }) {
  const t = useT();
  const partners = usePartnerChoices(workspaceId);
  const seen = new Set<string>();
  const said = (l: EntryLine): string =>
    [
      typeof l.costCenter === 'string' && l.costCenter !== '' ? (refs.costCenters.get(l.costCenter)?.name ?? '') : '',
      typeof l.partner === 'string' && l.partner !== '' ? partners.nameOf(l.partner) : '',
    ]
      .filter((x) => x !== '')
      .join(', ');
  const rate = (l: EntryLine): number => {
    const code = typeof l.taxCode === 'string' ? refs.codes.get(l.taxCode) : undefined;
    return code === undefined ? 0 : displayRateBp(code.kind, code.rateBp, l.supplyDate ?? date);
  };
  const share = (l: EntryLine): boolean => rate(l) === 0 && isVatAccount(refs.accounts.get(l.account));
  const texts = !phone && lines.some((l) => said(l) !== '');
  // Only where a rate can be said: a tax line alone already says it in its account's name.
  const vat = lines.some((l) => rate(l) > 0);
  const debit = (l: EntryLine): boolean => ((l.baseDebit ?? l.debit) ?? 0) > 0;
  const ordered = [...lines.filter(debit), ...lines.filter((l) => !debit(l))];
  const amount = (minor: number | null | undefined): string => (typeof minor === 'number' && minor > 0 ? figure(minor) : '');
  return (
    <table className="jl-legs">
      <thead>
        <tr>
          <th scope="col">{t('entry.account')}</th>
          {texts && <th scope="col">{t('entry.text')}</th>}
          {vat && <th scope="col">{t('entry.mwst')}</th>}
          <th scope="col" className="jl-end">
            {t('entry.debit')}
          </th>
          <th scope="col" className="jl-end">
            {t('entry.credit')}
          </th>
        </tr>
      </thead>
      <tbody>
        {ordered.map((l, i) => {
          const account = refs.accounts.get(l.account);
          const first = !seen.has(l.account);
          seen.add(l.account);
          return (
            <tr key={l.id ?? i}>
              <td>
                <AccountWords number={account?.number ?? ''} name={account?.name ?? ''} named={first} plain />
              </td>
              {texts && <td className="jl-dim">{said(l)}</td>}
              {vat && (
                <td className="t-num">
                  {rate(l) > 0 ? (
                    `${(rate(l) / 100).toFixed(1)} %`
                  ) : share(l) ? (
                    <Tooltip content={t('journal.vatShare')}>
                      <span className="jl-dim jl-glyph" role="img" aria-label={t('journal.vatShare')}>
                        <PercentGlyph size={16} />
                      </span>
                    </Tooltip>
                  ) : null}
                </td>
              )}
              <td className="jl-end t-num">{amount(l.baseDebit ?? l.debit)}</td>
              <td className="jl-end t-num">{amount(l.baseCredit ?? l.credit)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** An account: number and name where it is named, else the number with the name on hover. */
export function AccountWords({ number, name, named, plain = false }: { number: string; name: string; named: boolean; /** The name in the text ink (the opened booking), not dim (the list). */ plain?: boolean }) {
  if (named) {
    return (
      <span className="jl-cut" title={`${number} ${name}`}>
        <span className="t-num">{number}</span> <span className={plain ? undefined : 'jl-dim'}>{name}</span>
      </span>
    );
  }
  return (
    <Tooltip content={`${number} ${name}`}>
      <span className="t-num">{number}</span>
    </Tooltip>
  );
}

/** Where it came from, its other half, and the currency it was in. */
function Facts({ row, lines, onJump }: { row: JournalEntry; lines: readonly EntryLine[]; onJump: (entryId: string) => void }) {
  const t = useT();
  const fx = useMemo(() => fxDisclosureOf(lines), [lines]);
  const source = row.sourceLink ?? null;
  const name = source === null ? '' : t(`journal.from.${source.kind}`);
  // The row above already says «Rechnung R-12»: then the link is only its way there.
  const known = source !== null && source.label !== null && (row.description ?? '').includes(source.label);
  return (
    <>
      {source !== null && (
        <Link className="jl-fact jl-fact--act" to={source.route}>
          <OpenGlyph size={16} aria-hidden="true" />
          <span>{source.label === null || known ? name : `${name} ${/^\d{4}-\d{2}-\d{2}$/.test(source.label) ? t('journal.from.of', { date: formatDate(source.label) }) : source.label}`}</span>
        </Link>
      )}
      {fx !== null && (
        <p className="jl-fact t-num">
          <ExchangeGlyph size={16} />
          <span>{t(fx.mixed ? 'journal.fxMixed' : 'journal.fx', { amount: `${fx.currency} ${figure(fx.transactionDebitMinor)}`, rate: fx.rate })}</span>
        </p>
      )}
      {row.reversedBy != null && (
        <button type="button" className="jl-fact jl-fact--act" onClick={() => onJump(row.reversedBy?.entryId ?? '')}>
          <ReversalGlyph />
          <span>{t('journal.reversedBy', { number: row.reversedBy.number ?? '', date: formatDate(row.reversedBy.date) })}</span>
        </button>
      )}
      {row.reverses != null && (
        <button type="button" className="jl-fact jl-fact--act" onClick={() => onJump(row.reverses?.entryId ?? '')}>
          <ReversalGlyph />
          <span>{t('journal.reversalOf', { number: row.reverses.number ?? '', date: formatDate(row.reverses.date) })}</span>
        </button>
      )}
    </>
  );
}

function BookedBy({ entry, session }: { entry: JournalEntry; session: string | null }) {
  const t = useT();
  const who = whoSaid(useSeatNames()(entry.createdBy), t);
  if (entry.createdAt === undefined || entry.createdAt === null) return null;
  const day = bookDayOf(entry.createdAt);
  // The booking's own day needs no second mention, any other day does.
  const time = `${day === entry.date ? '' : `${formatDate(day)} `}${clock(entry.createdAt)}`;
  const said = (
    <>
      <ClockGlyph size={16} />
      <span>{who === '' ? t('journal.bookedAtTime', { time }) : `${who}, ${time}`}</span>
    </>
  );
  return (
    <Tooltip content={t('journal.bookedAt', { date: formatDate(day), time: clock(entry.createdAt) })}>
      {session !== null ? (
        <Link className="jl-fact jl-fact--act jl-dim t-num" to={`/agent?session=${encodeURIComponent(session)}`}>{said}</Link>
      ) : (
        <span className="jl-fact jl-dim t-num" tabIndex={0}>{said}</span>
      )}
    </Tooltip>
  );
}

/** Mehr → Stornieren: the day and the one button, or where this booking is taken back. */
function Reverse({ workspaceId, row, owner, ready, onWritten }: { workspaceId: string; row: JournalEntry; owner: ReversalOwner | null; ready: boolean; onWritten: EntryInlineProps['onWritten'] }) {
  const t = useT();
  const client = useClient();
  const [open, setOpen] = useState(false);
  // Never before the booking it takes back: one dated ahead is undone on its own day.
  const [date, setDate] = useState<string | null>(() => (row.date > bookToday() ? row.date : bookToday()));
  const [busy, setBusy] = useBusy();
  const [refused, setRefused] = useState<Err | null>(null);
  const anchor = useRef<HTMLSpanElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const key = useRef(newIdempotencyKey());
  useDismiss(open, [anchor, card], (refocus) => {
    setOpen(false);
    if (refocus) anchor.current?.querySelector('button')?.focus();
  });
  const held = owner === null ? null : ownedByWording({ error: 'owned_by', ...owner });
  const reverse = async () => {
    if (date === null || !setBusy(true)) return;
    setRefused(null);
    const { body } = await client.call('reverse_entry', { workspaceId, entryId: row.id, date, idempotencyKey: key.current });
    if (isErr(body)) {
      setBusy(false);
      setRefused(body);
      return;
    }
    const read = await client.call('get_entry', { workspaceId, entryId: (body as unknown as { reversalId: string }).reversalId });
    const by = isErr(read.body) ? '' : ((read.body as unknown as Opened).entry.number ?? '');
    setBusy(false);
    setOpen(false);
    onWritten(t('journal.said.reversed', { number: row.number ?? '', by }), row.id);
  };
  return (
    <span ref={anchor}>
      <OverflowMenu label={t('journal.more')} items={[{ key: 'reverse', label: t('entry.reverse'), disabled: !ready, onSelect: () => setOpen(true) }]} />
      <FloatingCard open={open} anchorRef={anchor} cardRef={card} align="end" estimate={90} follow dialog aria-label={t('entry.reverse')} onDismiss={() => setOpen(false)} className="jl-pop jl-pop--text">
        {row.reversedBy != null ? (
          <p>{t('journal.reversedAlready', { number: row.reversedBy.number ?? '' })}</p>
        ) : owner !== null ? (
          <>
            <p>{held === null ? t('journal.ownedElsewhere') : t(held.messageKey, held.namesStep === true ? { step: migrationHoldStep({ ...owner }, t) } : {})}</p>
            {held !== null && (
              <Link className="btn btn--secondary btn--sm" to={held.href === '/abschluss' ? closingAddressOf(owner.verb, row.date) : held.href}>
                {t(held.linkKey)}
              </Link>
            )}
          </>
        ) : (
          <>
            <span className="jl-dim">{t('journal.reverseOn')}</span>
            <div className="jl-pop__form">
              <DateField value={date} ariaLabel={t('journal.reverseDate')} onChange={setDate} />
              <button type="button" className="btn btn--accent btn--sm" data-money-commit="reverse_entry" disabled={date === null || busy} onClick={() => void reverse()}>
                {t('entry.reverse')}
              </button>
            </div>
            {refused !== null && <Refusal error={refused} onEdit={null} />}
          </>
        )}
      </FloatingCard>
    </span>
  );
}

function Refusal({ error, onEdit }: { error: Err; onEdit: (() => void) | null }) {
  const t = useT();
  return (
    <div className="jl-refusal">
      <ErrorBanner error={error} />
      {onEdit !== null && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={onEdit}>
          {t('journal.edit')}
        </button>
      )}
    </div>
  );
}

/** The receipt itself, or the place to drop the one that is missing; nothing where none is expected. */
function Receipt({ workspaceId, row, records, nonce, canRead, onAttach }: { workspaceId: string; row: JournalEntry; records: readonly { kind: string; id: string }[] | null; nonce: number; canRead: boolean; onAttach: ((file: File) => void) | null }) {
  const t = useT();
  const client = useClient();
  const [files, setFiles] = useState<readonly BelegPreviewFile[] | null>(null);
  const at = JSON.stringify(records);
  useEffect(() => {
    const from = JSON.parse(at) as { kind: string; id: string }[] | null;
    if (from === null || !canRead) return undefined;
    let live = true;
    void receiptFilesAt(client, workspaceId, from).then((found) => {
      if (live) setFiles(found);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, at, nonce, canRead]);
  if (files !== null && files.length > 0) {
    return (
      <div className="jl-receipt">
        <BelegPreview key={files.map((f) => f.fileId).join()} workspaceId={workspaceId} files={files} compact bare onAttach={onAttach === null ? null : (picked) => picked.forEach(onAttach)} />
      </div>
    );
  }
  if (files === null || onAttach === null || row.receipt?.state !== 'missing') return null;
  return <FileDrop className="jl-drop" accept={RECEIPT_TYPES} label={t('journal.attach')} prompt="" onFiles={(picked) => picked.forEach(onAttach)} />;
}
