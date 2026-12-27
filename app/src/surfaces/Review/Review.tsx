/**
 * A25 §11 (D311, the owner's pick C, 22.12.2026), the page Prüfung (`/review`): a month of posted entries, reviewed and
 * then locked. TILL looks first: the entries it can name a reason for stand open («Auffällig»), the ones somebody marked
 * below them, the calm rest in one closed group that is laid open with one press and approved with a second.
 *
 * WHAT STAYS TRUE FROM D115 AND D152. Every act writes `entry_review` metadata alone; the posted entry never changes
 * (§H-AUDIT). A soft-closed month stays reviewable, a hard lock is read-only. No act rests disabled where it can be
 * absent. A read or a write that started under another workspace or period never paints over the one on screen.
 *
 * APPROVING MANY IS BY ID. `approve_entries` gets exactly the entries on the screen, each with the token of what was
 * seen; the engine leaves out what changed since, and what was left out or arrived meanwhile is said, never swept along.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { useWorkspaceId } from '../../app/workspace';
import { fiscalYearStartFor } from '../../../../src/core/reports/statementPeriod.js';
import { ActionFeedback } from '../../components/ActionFeedback';
import { HeaderFilterButton, useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import { OpenRingGlyph, VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tooltip } from '../../components/Tooltip';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, isRightRefusal, refusalText } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { useI18n } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatCalendar } from '../../lib/format';
import { commitAck, useCommitAck } from '../../lib/motion';
import { usePref } from '../../lib/prefs';
import { useAskReason } from '../../lib/useAskReason';
import { MonthPicker } from './MonthPicker';
import { Pop } from './Pop';
import { draftOf, useNoteBox } from './noteBox';
import { ReviewEntryOpen, type OpenDetail } from './ReviewEntryOpen';
import { ReviewGear } from './ReviewGear';
import { useAccountNames } from './accountNames';
import { ReviewOne, type OneParts } from './ReviewOne';
import { ReviewList } from './ReviewList';
import { ReviewAnswered } from './ReviewAnswered';
import type { CodeWord } from './CodeAnswer';
import { ReviewReceipt, useAttachReceipt } from './ReviewReceipt';
import { REVIEW_GROUPS, REVIEW_VIEW, currentMonth, groupOf, lacksReceipt, parseReviewChecks, ratesOf, textOf, type Answered, type ReviewEntry, type ReviewGroup, type ReviewStatus } from './model';
import { reasonFilterWord } from './reasonWords';
import { figure } from './words';
import './Review.css';

const DownloadGlyph = VOCABULARY.download.glyph;
const FlagGlyph = VOCABULARY.flag.glyph;
const ApproveGlyph = VOCABULARY.approve.glyph;
const SearchGlyph = VOCABULARY.search.glyph;

/**
 * A per-act nonce, so each approve, flag, comment and lock is its own event rather than an idempotent
 * replay. A key fixed to the entry or the period (`approve:<ws>:<entry>`, `lock:<ws>:<period>`) made a
 * second act replay the FIRST act's stored success once the state had moved on: approve, flag, approve
 * again left the entry flagged; lock, unlock, lock again wrote no lock and still answered `hard`. A
 * double click is not a second act: the in-flight guards below stop it before a second request.
 */
function nonce(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The strongest lock `list_period_locks` holds over the loaded period, or null when it is open. A
 * month (`YYYY-MM`) is locked by its own lock OR by a lock on its calendar year (a year seal covers
 * the month within it).
 *
 * THE KIND MATTERS (F-07, J4.3). A `soft` lock is A03's reversible month close: it refuses POSTINGS
 * into the month and nothing else, and the review verbs write review metadata, never a posting
 * (`src/core/review/shared.ts`, the one INSERT-only writer). So a soft-closed month stays reviewable
 * here: the story's order is close, then review, then lock. Only a `hard` lock (the Treuhänder's own
 * `lock_period`, a filed MWST period, a closed year) turns the surface read-only.
 */
type LockKind = 'soft' | 'hard' | null;
function lockKindOf(locks: unknown, periodStr: string, fiscalYearStart: string): LockKind {
  const record = typeof locks === 'object' && locks !== null ? (locks as Record<string, unknown>) : null;
  const list = record?.locks;
  if (!Array.isArray(list)) return null;
  const isMonth = periodStr.length === 7;
  // A year's lock carries the calendar year the business year starts in: February 2027 stands under «2026» from April on.
  const yearOf = isMonth ? fiscalYearStartFor(`${periodStr}-01`, fiscalYearStart).slice(0, 4) : periodStr;
  let kind: LockKind = null;
  for (const raw of list) {
    const lock = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
    const p = lock?.period;
    if (p !== periodStr && !(isMonth && p === yearOf)) continue;
    if (lock?.kind === 'hard') return 'hard';
    kind = 'soft';
  }
  return kind;
}

/** `approve_entries` takes this many at once; a longer list goes in several calls. */
const APPROVE_AT_ONCE = 500;
const TOAST_MS = 4000;
/** With a way back in it, a message stays long enough to be read and reached. */
const UNDO_MS = 10_000;

/** What was laid open, as it was seen then: a later read of the list never slips anything into it. */
type Seen = ReadonlyMap<string, string>;
const seenOf = (list: readonly ReviewEntry[]): Seen => new Map(list.map((e) => [e.entryId, e.seen]));
const GROUPS_AT_REST: Record<ReviewGroup, boolean> = { odd: true, flagged: true, calm: false, approved: false };

type Chip = 'open' | 'flagged' | 'receipt';

function usePhone(): boolean {
  const query = '(max-width: 767px)';
  const [phone, setPhone] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(query);
    const change = () => setPhone(mq.matches);
    change();
    mq.addEventListener?.('change', change);
    return () => mq.removeEventListener?.('change', change);
  }, []);
  return phone;
}

/** What the engine answers without the right; the page names it without asking. */
const NO_REVIEW: Err = { ok: false, error: 'permission_denied', capability: CAP.review };

export function Review() {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canReview = useCan(CAP.review);
  const canManagePeriods = useCan(CAP.managePeriods);
  const phone = usePhone();
  const [ownLayout] = usePref<string>('review.view');
  const [ownAfter] = usePref<string>('review.after_approve');
  const [ownActs] = usePref<string>('review.row_acts');
  const [ownVat] = usePref<string>('review.vat_column');
  const accountNames = useAccountNames();
  const askReason = useAskReason();

  // `/review?period=2026-11` (the month end's line) opens on that month, `?period=2026` on that year.
  const [params] = useSearchParams();
  const linked = params.get('period') ?? '';
  const [period, setPeriod] = useState(/^\d{4}(-(0[1-9]|1[0-2]))?$/.test(linked) ? linked : currentMonth());
  const periodLabel = formatCalendar(period, locale);
  const [status, setStatus] = useState<ReviewStatus | null>(null);
  // The person's own choice, else what an admin set for everybody.
  const workspaceView = status?.view ?? REVIEW_VIEW;
  const layout = ownLayout === 'workspace' ? workspaceView.layout : ownLayout;
  const one = layout === 'one_by_one';
  const afterApprove = ownAfter === 'workspace' ? workspaceView.afterApprove : ownAfter;
  const rowActs = ownActs === 'workspace' ? workspaceView.rowActs : ownActs;
  const vatColumn = ownVat === 'workspace' ? workspaceView.vatColumn : ownVat;
  const [currency, setCurrency] = useState('CHF');
  const [lockKind, setLockKind] = useState<LockKind>(null);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState<Err | null>(null);
  const readOnly = lockKind === 'hard';

  const [groupsOpen, setGroupsOpen] = useState(GROUPS_AT_REST);
  /** The calm group laid open by the first press: its entries as they were seen, and every entry known at that moment. */
  const [armed, setArmed] = useState<{ seen: Seen; known: ReadonlySet<string> } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [picked, setPicked] = useState<Seen>(new Map());
  const [chip, setChip] = useState<Chip | null>(null);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [sweeping, setSweeping] = useState(false);
  const [locking, setLocking] = useState(false);
  const [toast, setToast] = useState<{ words: string; undo?: () => void } | null>(null);
  const [told, setTold] = useState<string | null>(null);
  /** A word on a missing MWST code that was not stored, and how to say it again. */
  const [unsaid, setUnsaid] = useState<{ words: string; again: () => void } | null>(null);
  /** The entry whose note field takes the focus once it is open. */
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [committed, setCommitted] = useState<{ entryId: string; seq: number } | null>(null);
  const lockedRef = useRef<HTMLSpanElement | null>(null);
  const [justLocked, setJustLocked] = useState(false);

  // THE STALE-READ GUARD: the scope on screen, read again after every await.
  const scopeRef = useRef({ workspaceId, period });
  scopeRef.current = { workspaceId, period };
  const readSeq = useRef(0);
  const isCurrent = useCallback((ws: string | null, p: string) => scopeRef.current.workspaceId === ws && scopeRef.current.period === p, []);
  const working = useRef(new Set<string>());

  const load = useCallback(async (): Promise<ReviewStatus | null> => {
    if (workspaceId === null || !canReview) return null;
    const seq = ++readSeq.current;
    setFailed(false);
    const [checksRes, profileRes, locksRes] = await Promise.all([
      client.call('review_checks', { workspaceId, period }),
      client.call('get_company_profile', { workspaceId }),
      client.call('list_period_locks', { workspaceId }),
    ]);
    if (seq !== readSeq.current || !isCurrent(workspaceId, period)) return null;
    const parsed = isErr(checksRes.body) ? null : parseReviewChecks(checksRes.body);
    if (parsed === null) {
      const refused = isErr(checksRes.body) && isRightRefusal(checksRes.body) ? checksRes.body : null;
      setDenied(refused);
      setFailed(refused === null);
      setStatus(null);
      return null;
    }
    let fiscalYearStart = '01-01';
    if (!isErr(profileRes.body)) {
      const { baseCurrency: base, fiscalYearStart: starts } = (profileRes.body as { profile?: { baseCurrency?: unknown; fiscalYearStart?: unknown } }).profile ?? {};
      if (typeof starts === 'string') fiscalYearStart = starts;
      if (typeof base === 'string' && base !== '') setCurrency(base);
    }
    // Not knowing whether the month is locked is not knowing what may be done to it.
    if (isErr(locksRes.body) && locksRes.body.error !== 'permission_denied') {
      setFailed(true);
      setStatus(null);
      return null;
    }
    setLockKind(isErr(locksRes.body) ? null : lockKindOf(locksRes.body, period, fiscalYearStart));
    setDenied(null);
    setStatus(parsed);
    return parsed;
  }, [client, workspaceId, period, isCurrent, canReview]);
  // A write's re-read always reads the scope on screen NOW, never the one the write began under.
  const loadRef = useRef(load);
  loadRef.current = load;

  // A new period or workspace is a new list: nothing opened, ticked or said carries over to it.
  useEffect(() => {
    setStatus(null);
    setLockKind(null);
    setGroupsOpen(GROUPS_AT_REST);
    setArmed(null);
    setOpenId(null);
    queueAt.current = 0;
    setPicked(new Map());
    setChip(null);
    setQuery('');
    setSearching(false);
    setToast(null);
    setTold(null);
    setUnsaid(null);
    setCommitted(null);
    setJustLocked(false);
    void load();
  }, [load]);

  useCommitAck(committed === null ? null : `${committed.entryId}#${committed.seq}`, status);
  useEffect(() => (justLocked ? commitAck(lockedRef.current) : undefined), [justLocked]);
  useEffect(() => {
    if (toast === null) return undefined;
    const timer = window.setTimeout(() => setToast(null), toast.undo === undefined ? TOAST_MS : UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Another view of the same entries: what was ticked or laid open belongs to the one before.
  useEffect(() => {
    setPicked(new Map());
    setArmed(null);
    setOpenId(null);
    setNoteFor(null);
  }, [layout]);

  // --- what is on the screen ------------------------------------------------------------------------

  const entries = useMemo(() => status?.entries ?? [], [status]);
  const counts = useMemo(
    () => ({
      open: entries.filter((e) => e.status === 'open').length,
      flagged: entries.filter((e) => e.status === 'flagged').length,
      receipt: entries.filter(lacksReceipt).length,
    }),
    [entries],
  );
  const clean = entries.length > 0 && counts.open === 0 && counts.flagged === 0;

  const reasonFront = workspaceView.reasonPlace === 'front';
  const columns = useMemo<HeaderColumn<ReviewEntry>[]>(() => {
    const receiptWord = (e: ReviewEntry) => t(e.receipt.count > 0 ? 'review.receipt.there' : e.receipt.needed ? 'review.receipt.missing' : 'review.receipt.notNeeded');
    const whyWord = (e: ReviewEntry) => (e.status === 'open' ? (e.reasons.length > 0 ? e.reasons.map((r) => reasonFilterWord(t, r, e)) : [t(layout === 'odd' ? 'review.group.calm' : 'review.status.open')]) : [t(`review.group.${e.status}`)]);
    const reason: HeaderColumn<ReviewEntry> = { key: 'reason', label: t(layout === 'odd' ? 'review.col.reason' : 'review.col.status'), kind: 'text', value: whyWord };
    return [
      ...(reasonFront ? [reason] : []),
      { key: 'date', label: t('review.col.date'), kind: 'date', value: (e) => e.date },
      { key: 'number', label: t('review.col.number'), kind: 'text', align: 'end', value: (e) => e.number },
      { key: 'text', label: t('review.col.description'), kind: 'text', value: (e) => textOf(e, t('review.reversal')) },
      { key: 'debit', label: t('review.col.debit'), kind: 'account', value: (e) => (e.debit === null ? null : { number: e.debit.number, name: e.debit.name }) },
      { key: 'credit', label: t('review.col.credit'), kind: 'account', value: (e) => (e.credit === null ? null : { number: e.credit.number, name: e.credit.name }) },
      ...(vatColumn === 'show' ? [{ key: 'vat', label: t('review.col.vat'), kind: 'text', align: 'end', value: (e: ReviewEntry) => ratesOf(e) || null, blankLabel: t('review.withoutVat') } as const] : []),
      { key: 'amount', label: currency, kind: 'amount', align: 'end', value: (e) => ({ minor: e.totalMinor, currency }) },
      { key: 'receipt', label: t('review.col.receipt'), kind: 'text', value: receiptWord },
      ...(reasonFront ? [] : [reason]),
    ];
  }, [t, currency, vatColumn, reasonFront, layout]);

  const found = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('de-CH');
    return entries.filter(
      (e) =>
        (chip === null || (chip === 'receipt' ? lacksReceipt(e) : e.status === chip)) &&
        (q === '' || [e.number, textOf(e, t('review.reversal')), e.description, e.ref, figure(e.totalMinor), e.debit?.number, e.debit?.name, e.credit?.number, e.credit?.name].filter(Boolean).join(' ').toLocaleLowerCase('de-CH').includes(q)),
    );
  }, [entries, chip, query]);
  const { rows, view } = useHeaderFilter(found, columns, { id: `review.${workspaceId ?? ''}` });
  const narrowed = chip !== null || query.trim() !== '' || view.activeCount > 0;
  const groups = useMemo(
    () => layout !== 'odd' ? (rows.length > 0 ? [{ group: 'calm' as const, rows, open: true }] : []) : REVIEW_GROUPS.map((group) => ({ group, rows: rows.filter((e) => groupOf(e) === group), open: narrowed || groupsOpen[group] })).filter((g) => g.rows.length > 0),
    [rows, narrowed, groupsOpen, layout],
  );
  const shown = useMemo(() => groups.flatMap((g) => (g.open ? g.rows : [])), [groups]);
  // Only what is on the screen counts as ticked: an entry a filter hid is not acted on.
  const ticked = useMemo(() => shown.filter((e) => picked.has(e.entryId) && e.status !== 'approved'), [shown, picked]);

  // One after the other: what is still to do, with the entry shown even once it is approved; everything, once all is.
  const queue = useMemo(() => {
    if (!one) return [];
    const every = chip !== null || readOnly || rows.every((e) => e.status === 'approved');
    return every ? rows : rows.filter((e) => e.status !== 'approved' || e.entryId === openId);
  }, [one, rows, chip, readOnly, openId]);
  const queueAt = useRef(0);
  const currentAt = queue.findIndex((e) => e.entryId === openId);
  // The one shown left the queue (a filter, an approval elsewhere): the one in its place is next.
  const current = one ? (queue[currentAt] ?? queue[Math.min(queueAt.current, queue.length - 1)] ?? null) : null;
  const currentId = current?.entryId ?? null;
  useEffect(() => {
    if (!one) return;
    if (currentAt >= 0) queueAt.current = currentAt;
    else if (currentId !== null) setOpenId(currentId);
  }, [one, currentAt, currentId]);

  const clearFilters = () => {
    setChip(null);
    setQuery('');
    setSearching(false);
    view.clearAll();
  };

  // Nothing of what was laid open is left to approve: the group is at rest again, and what came since needs its own look.
  const laidOpen = armed === null ? 0 : (groups.find((g) => g.group === 'calm')?.rows ?? []).filter((e) => armed.seen.has(e.entryId)).length;
  useEffect(() => {
    if (armed !== null && status !== null && laidOpen === 0) setArmed(null);
  }, [armed, status, laidOpen]);

  // --- the acts -------------------------------------------------------------------------------------

  /** After an act the list is read again; focus lands on the same entry, or on the one that took its place. */
  const settle = useCallback(async (entryId: string, land: boolean): Promise<ReviewStatus | null> => {
    const focusable = (id: string) => document.querySelector<HTMLElement>(`[data-rv-entry="${CSS.escape(id)}"] .rv-opener`);
    const order = [...document.querySelectorAll<HTMLElement>('[data-rv-entry]')].map((el) => el.dataset.rvEntry ?? '');
    const next = order[order.indexOf(entryId) + 1] ?? order[order.indexOf(entryId) - 1];
    const read = await loadRef.current();
    if (land) setCommitted((c) => ({ entryId, seq: (c?.seq ?? 0) + 1 }));
    window.setTimeout(() => {
      const active = document.activeElement;
      // Never take the focus from a control the person has moved to meanwhile.
      if (active !== null && active !== document.body && active.isConnected && !(active instanceof HTMLButtonElement && active.disabled)) return;
      (document.querySelector<HTMLElement>('.rv-opener[aria-current="true"]') ?? focusable(entryId) ?? (next === undefined ? null : focusable(next)) ?? document.querySelector<HTMLElement>('.rv-group-button, .rv-one'))?.focus({ preventScroll: true });
    }, 0);
    return read;
  }, []);

  /** What is told of a scope the person has left since names it. */
  const placed = useCallback(
    (words: string) => (isCurrent(workspaceId, period) ? words : `${scopeRef.current.workspaceId === workspaceId ? periodLabel : t('review.elsewhere', { period: periodLabel })}: ${words}`),
    [workspaceId, period, periodLabel, isCurrent, t],
  );

  // --- the notes: stored when their field is left; an act on the same entry waits for them -----------
  const box = useNoteBox(client, workspaceId, (ws, reviewId) => {
    if (scopeRef.current.workspaceId !== ws) return;
    if (reviewId !== null) setToast({ words: t('review.noteStored'), undo: () => void takeNote(reviewId, true) });
    void loadRef.current();
  });
  const boxRef = useRef(box);
  boxRef.current = box;

  /** One review write on one entry: one at a time per entry, after its note, its refusal said, the list read again. */
  const act = useCallback(
    async (verb: 'approve_entry' | 'flag_entry' | 'unflag_entry', entryId: string): Promise<boolean> => {
      if (workspaceId === null || working.current.has(entryId)) return false;
      working.current.add(entryId);
      setBusy(new Set(working.current));
      setTold(null);
      try {
        // A tap on some phones leaves the focus in the field, so the act stores the words itself, first.
        await boxRef.current.store(entryId, true);
        const { body } = await client.call(verb, { workspaceId, entryId, idempotencyKey: `${verb}:${workspaceId}:${entryId}:${nonce()}` });
        if (isErr(body)) {
          setTold(placed(t('review.failed')));
          return false;
        }
        if (isCurrent(workspaceId, period)) await settle(entryId, true);
        else await loadRef.current();
        return true;
      } finally {
        working.current.delete(entryId);
        setBusy(new Set(working.current));
      }
    },
    [client, workspaceId, period, isCurrent, settle, placed, t],
  );

  const approve = async (entry: ReviewEntry) => {
    if (one) {
      const after = queue[queue.findIndex((e) => e.entryId === entry.entryId) + 1] ?? queue[0];
      if (!(await act('approve_entry', entry.entryId)) || !isCurrent(workspaceId, period)) return;
      setOpenId((open) => (open === entry.entryId ? (after === undefined || after.entryId === entry.entryId ? null : after.entryId) : open));
      return;
    }
    // «Nächste öffnen» goes on to what still needs a look, never into the calm rest.
    const look = shown.filter((e) => (layout === 'odd' ? groupOf(e) === 'odd' || groupOf(e) === 'flagged' : e.status !== 'approved'));
    const next = look[look.findIndex((e) => e.entryId === entry.entryId) + 1];
    if (!(await act('approve_entry', entry.entryId)) || !isCurrent(workspaceId, period)) return;
    setOpenId((open) => (open === entry.entryId ? (afterApprove === 'next' ? (next?.entryId ?? null) : null) : open));
  };
  const flag = async (entry: ReviewEntry) => {
    const after = one ? queue[queue.findIndex((e) => e.entryId === entry.entryId) + 1] : undefined;
    const worded = draftOf(entry.entryId).trim() !== '';
    if (!(await act('flag_entry', entry.entryId))) return;
    // The workspace asks for a word with a mark (D204): the entry is marked and opens on its note; it never insists.
    if (askReason && !worded && isCurrent(workspaceId, period)) {
      setOpenId(entry.entryId);
      setNoteFor(entry.entryId);
    } else if (after !== undefined && isCurrent(workspaceId, period)) {
      setOpenId((open) => (open === entry.entryId ? after.entryId : open));
    }
  };
  /** A stored note taken back, or put back: it stays on record either way. */
  const takeNote = async (reviewId: string, withdrawn: boolean) => {
    if (workspaceId === null) return;
    setToast(null);
    setTold(null);
    const { body } = await client.call('withdraw_note', { workspaceId, reviewId, withdrawn, idempotencyKey: `withdraw_note:${workspaceId}:${reviewId}:${nonce()}` });
    if (isErr(body)) setTold(placed(t('review.failed')));
    await loadRef.current();
  };

  /**
   * A word on a missing MWST code, said or taken back (`vat_no_code_state`), one at a time per entry or statement. When no
   * answer came, saying it again repeats the same request, so it is never said twice; a refusal is asked anew.
   */
  const codeWord = async (subject: string, entryId: string, input: Record<string, unknown>, done: (statementId: string, read: ReviewStatus | null) => { words: string; undo?: () => void }, key = `vat_no_code_state:${workspaceId}:${subject}:${nonce()}`) => {
    if (workspaceId === null || working.current.has(subject)) return;
    working.current.add(subject);
    setBusy(new Set(working.current));
    setTold(null);
    setUnsaid(null);
    setToast(null);
    try {
      await boxRef.current.store(entryId, true);
      const { body } = await client.call('vat_no_code_state', { workspaceId, ...input, idempotencyKey: key });
      if (isErr(body)) {
        const lost = body.error === 'transport_error';
        const words = placed(t('review.code.failed', { why: lost ? t('review.code.lost') : refusalText(t, body, { own: 'review.code.refusal' }) }));
        if (isCurrent(workspaceId, period)) setUnsaid({ words, again: () => void codeWord(subject, entryId, input, done, lost ? key : undefined) });
        else setTold(words);
        if (!lost) await loadRef.current();
        return;
      }
      const statementId = (body as unknown as { statement?: { statementId?: string } }).statement?.statementId ?? '';
      if (!isCurrent(workspaceId, period)) {
        await loadRef.current();
        return;
      }
      const read = await settle(entryId, true);
      if (isCurrent(workspaceId, period)) setToast(done(statementId, read));
    } finally {
      working.current.delete(subject);
      setBusy(new Set(working.current));
    }
  };
  const takeBack = (statementId: string, entryId: string) => void codeWord(statementId, entryId, { takeBack: statementId }, () => ({ words: t('review.code.takenBack') }));
  const answerCode = (entry: ReviewEntry, { accountId }: CodeWord) => {
    const account = entry.codeQuestion?.costs.find((c) => c.accountId === accountId);
    const asked = entries.filter((e) => e.codeQuestion !== null).map((e) => e.entryId);
    void codeWord(entry.entryId, entry.entryId, { entryId: entry.entryId, ...(accountId === null ? {} : { scope: 'supplier', accountId }) }, (statementId, read) => {
      const count = read?.answered.find((a) => a.statementId === statementId)?.entryIds.filter((id) => asked.includes(id)).length ?? 1;
      const subject = account === undefined ? (entry.number === null ? (textOf(entry, t('review.reversal')) ?? t('review.noText')) : t('review.numbered', { number: entry.number })) : `${t('review.code.toastFor', { name: entry.codeQuestion?.payee ?? '', account: account.number })}, ${t(count === 1 ? 'review.code.booking' : 'review.code.bookings', { count })}`;
      return { words: t('review.code.toast', { subject }), undo: () => takeBack(statementId, entry.entryId) };
    });
  };

  /** Approve exactly these entries, as they were seen; say what stayed out and what has arrived since. */
  const approveShown = async (seen: Seen, before: ReadonlySet<string>) => {
    const list = [...seen].map(([entryId, token]) => ({ entryId, seen: token }));
    if (workspaceId === null || sweeping || list.length === 0) return;
    setSweeping(true);
    setTold(null);
    let done = 0;
    let changed = 0;
    let already = 0;
    let broke = false;
    for (let i = 0; i < list.length && !broke; i += APPROVE_AT_ONCE) {
      const part = list.slice(i, i + APPROVE_AT_ONCE);
      const { body } = await client.call('approve_entries', { workspaceId, entries: part, idempotencyKey: `approve_entries:${workspaceId}:${nonce()}` });
      if (isErr(body)) broke = true;
      else {
        const res = body as unknown as { approvedCount: number; skipped: { reason: string }[] };
        done += res.approvedCount;
        changed += res.skipped.filter((s) => s.reason === 'changed').length;
        already += res.skipped.filter((s) => s.reason === 'already_approved').length;
      }
    }
    setSweeping(false);
    const read = await loadRef.current();
    const outcome = [broke ? t('review.told.failed') : '', changed > 0 ? t('review.told.changed', { count: changed }) : '', already > 0 ? t('review.told.already', { count: already }) : ''];
    if (!isCurrent(workspaceId, period)) {
      if (broke || changed > 0) setTold(placed(outcome.filter((x) => x !== '').join(' ')));
      return;
    }
    setArmed(null);
    setPicked(new Map());
    setOpenId(null);
    const arrived = (read?.entries ?? []).filter((e) => e.status !== 'approved' && !before.has(e.entryId)).length;
    window.setTimeout(() => {
      if (document.activeElement === document.body) document.querySelector<HTMLElement>('.rv-group-button, .rv-opener')?.focus({ preventScroll: true });
    }, 0);
    if (done > 0) setToast({ words: t('review.approvedToast', { count: done }) });
    const said = [...outcome, arrived > 0 ? t('review.told.arrived', { count: arrived }) : ''].filter((x) => x !== '');
    setTold(said.length > 0 ? said.join(' ') : null);
  };

  const flagTicked = async () => {
    if (workspaceId === null || sweeping) return;
    setSweeping(true);
    setTold(null);
    let missed = 0;
    for (const entry of ticked) {
      if (entry.status === 'flagged') continue;
      const { body } = await client.call('flag_entry', { workspaceId, entryId: entry.entryId, idempotencyKey: `flag_entry:${workspaceId}:${entry.entryId}:${nonce()}` });
      if (isErr(body)) missed += 1;
    }
    setSweeping(false);
    await loadRef.current();
    const here = isCurrent(workspaceId, period);
    if (missed > 0) setTold(placed(t('review.told.notFlagged', { count: missed })));
    if (here) setPicked(new Map());
  };

  const lock = async (on: boolean) => {
    if (workspaceId === null || locking) return;
    setLocking(true);
    setTold(null);
    const { body } = await client.call(on ? 'lock_period' : 'unlock_period', {
      workspaceId,
      period,
      ...(on ? { kind: 'hard', reason: 'treuhaender_review' } : {}),
      idempotencyKey: `${on ? 'lock' : 'unlock'}:${workspaceId}:${period}:${nonce()}`,
    });
    setLocking(false);
    if (isErr(body)) {
      setTold(t(on ? 'review.lock.failed' : 'review.lock.unlockFailed', { period: periodLabel }));
      return;
    }
    if (!isCurrent(workspaceId, period)) return;
    await loadRef.current();
    if (!isCurrent(workspaceId, period)) return;
    setJustLocked(on);
    setToast({ words: t(on ? 'review.lock.done' : 'review.lock.undone', { period: periodLabel }) });
  };

  const receipts = useAttachReceipt(workspaceId, () => {
    setToast({ words: t('review.receipt.attached') });
    void loadRef.current();
  });

  // --- the open entry -------------------------------------------------------------------------------

  const [detail, setDetail] = useState<{ id: string; detail: OpenDetail | null; failed: boolean } | null>(null);
  const [detailTry, setDetailTry] = useState(0);
  const names = useRef<{ ws: string; map: Map<string, string> } | null>(null);
  useEffect(() => {
    if (openId === null || workspaceId === null) return undefined;
    let live = true;
    // The lines of an entry already on screen stay while it is read again after an act.
    setDetail((d) => (d?.id === openId && !d.failed ? d : { id: openId, detail: null, failed: false }));
    void (async () => {
      const [entryRes, accountsRes] = await Promise.all([
        client.call('get_entry', { workspaceId, entryId: openId }),
        names.current?.ws === workspaceId ? null : client.call('list_accounts', { workspaceId, includeArchived: true }),
      ]);
      if (!live) return;
      if (accountsRes !== null && !isErr(accountsRes.body)) {
        const list = ((accountsRes.body as unknown as { accounts?: { id: string; number: string; name: string }[] }).accounts ?? []);
        names.current = { ws: workspaceId, map: new Map(list.map((a) => [a.id, `${a.number} ${a.name}`])) };
      }
      if (isErr(entryRes.body)) {
        setDetail({ id: openId, detail: null, failed: true });
        return;
      }
      const raw = entryRes.body as unknown as { notes?: OpenDetail['notes']; withdrawnNotes?: OpenDetail['notes']; lines?: { id: string; account: string; baseDebit: number; baseCredit: number; taxCode: string | null }[] };
      setDetail({
        id: openId,
        failed: false,
        detail: {
          lines: (raw.lines ?? []).map((l) => ({ id: l.id, account: l.account, name: names.current?.map.get(l.account) ?? '', debit: l.baseDebit, credit: l.baseCredit, taxCode: l.taxCode })),
          notes: raw.notes ?? [],
          withdrawn: raw.withdrawnNotes ?? [],
        },
      });
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, openId, status, detailTry]);

  /** Show one entry: its group opens, its row opens, and it comes into view. */
  const showEntry = (entryId: string) => {
    const entry = entries.find((e) => e.entryId === entryId);
    if (entry === undefined) return false;
    if (!shown.some((e) => e.entryId === entryId)) clearFilters();
    setGroupsOpen((g) => ({ ...g, [groupOf(entry)]: true }));
    setOpenId(entryId);
    window.setTimeout(() => {
      const row = document.querySelector<HTMLElement>(`[data-rv-entry="${CSS.escape(entryId)}"]`);
      const region = row?.closest('main') ?? null;
      if (row !== null && region !== null) region.scrollTop += row.getBoundingClientRect().top - region.getBoundingClientRect().top - region.clientHeight / 3;
      row?.querySelector<HTMLElement>('.rv-opener')?.focus({ preventScroll: true });
    }, 0);
    return true;
  };
  // The twin of the month before is not in this list: go to its month and open it there.
  const wanted = useRef<string | null>(null);
  const showTwin = (from: ReviewEntry, entryId: string) => {
    if (showEntry(entryId)) return;
    const twin = from.reasons.find((r) => r.check === 'duplicate');
    if (twin?.check !== 'duplicate') return;
    wanted.current = entryId;
    setPeriod(twin.twin.date.slice(0, 7));
  };
  const showEntryRef = useRef(showEntry);
  showEntryRef.current = showEntry;
  useEffect(() => {
    if (status === null || wanted.current === null) return;
    const id = wanted.current;
    wanted.current = null;
    showEntryRef.current(id);
  }, [status]);

  if (workspaceId === null) return <NoWorkspaceState />;

  if (!canReview || denied !== null) {
    return (
      <section className="rv" aria-labelledby="review-title">
        <SurfaceHeader title={t('review.title')} titleId="review-title" help={<SurfaceHelp surface="Review" />} />
        <PermissionDenied refusal={canReview && denied !== null ? denied : NO_REVIEW} />
      </section>
    );
  }

  const loading = status === null && !failed;
  const chips: { key: Chip; count: number; glyph: typeof FlagGlyph; warn?: boolean }[] = [
    { key: 'open', count: counts.open, glyph: OpenRingGlyph },
    { key: 'flagged', count: counts.flagged, glyph: FlagGlyph },
    { key: 'receipt', count: counts.receipt, glyph: WarnTriangleGlyph, warn: true },
  ];
  const chipWords = chips.filter((c) => c.count > 0 && c.key !== 'receipt').map((c) => t(`review.chip.${c.key}`, { count: c.count })).join(', ');
  const search = (
    <input
      type="search"
      className="field rv-search"
      autoFocus
      value={query}
      placeholder={t('review.search')}
      aria-label={t('review.search')}
      onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        setQuery('');
        setSearching(false);
      }}
    />
  );
  const tickedSum = ticked.reduce((s, e) => s + e.totalMinor, 0);
  const tickedFlagged = ticked.filter((e) => e.status === 'flagged').length;

  // What acts on the whole period or the ticked entries: right of the title, on a phone below it.
  const acts = readOnly ? (
      <>
        {canManagePeriods && (
          <button type="button" className="btn btn--secondary btn--sm" disabled={locking} onClick={() => void lock(false)}>
            {t('review.lock.unlock')}
          </button>
        )}
        <Link className="btn btn--secondary btn--sm" to={`/export?period=${encodeURIComponent(period)}`}>
          <DownloadGlyph size={16} />
          {t('review.toExport')}
        </Link>
      </>
    ) : ticked.length > 0 ? (
      <>
        <IconButton icon="close" small name={t('review.unselect')} context="" onClick={() => setPicked(new Map())} />
        <button type="button" className="btn btn--secondary btn--sm" disabled={sweeping} onClick={() => void flagTicked()}>
          <FlagGlyph size={16} />
          {t('review.flag')}
        </button>
        <Pop
          label={t('review.approveCount', { count: ticked.length })}
          trigger={(props) => (
            <button type="button" className="btn btn--secondary btn--sm" disabled={sweeping} {...props}>
              <ApproveGlyph size={16} />
              {t('review.approveCount', { count: ticked.length })}
            </button>
          )}
        >
          {(close) => (
            <div className="rv-pop-form">
              <p className="rv-num">{t('review.selection', { count: ticked.length, amount: `${currency} ${figure(tickedSum)}` })}</p>
              {tickedFlagged > 0 && (
                <p className="rv-pop-fact">
                  <FlagGlyph size={16} />
                  {t('review.chip.flagged', { count: tickedFlagged })}
                </p>
              )}
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  close();
                  void approveShown(new Map(ticked.map((e) => [e.entryId, picked.get(e.entryId) ?? e.seen])), new Set(entries.map((e) => e.entryId)));
                }}
              >
                <ApproveGlyph size={16} />
                {t('review.approve')}
              </button>
            </div>
          )}
        </Pop>
      </>
    ) : (
      canManagePeriods &&
      entries.length > 0 &&
      (clean ? (
        <Pop
          label={t('review.lock.confirmTitle', { period: periodLabel })}
          trigger={(props) => (
            <button type="button" className="btn btn--secondary btn--sm" disabled={locking} {...props}>
              <LockGlyph size={16} />
              {t('review.lockPeriod')}
            </button>
          )}
        >
          {(close) => (
            <div className="rv-pop-form">
              <p className="rv-pop-fact">
                <LockGlyph size={16} />
                {t('review.lock.consequence', { period: periodLabel })}
              </p>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  close();
                  void lock(true);
                }}
              >
                {t('review.lock.confirm')}
              </button>
            </div>
          )}
        </Pop>
      ) : (
        // Not yet: the button says why on hover and focus, and does nothing.
        <Tooltip content={chipWords} placement="bottom">
          <button type="button" className="btn btn--secondary btn--sm rv-not-yet" aria-disabled="true">
            <LockGlyph size={16} />
            {t('review.lockPeriod')}
          </button>
        </Tooltip>
      ))
    );

  const nothing = (
    <div className="rv-empty">
      <SearchGlyph size={24} />
      <p>{t('review.nothingFound')}</p>
      <button type="button" className="btn btn--ghost btn--sm" onClick={clearFilters}>
        {t('review.clearFilter')}
      </button>
    </div>
  );
  const openEntry = (entry: ReviewEntry, shape: { cut: boolean; narrow: boolean; acts: boolean }, one?: OneParts) => (
    <ReviewEntryOpen
      key={entry.entryId}
      entry={entry}
      detail={detail?.id === entry.entryId ? detail.detail : null}
      failed={detail?.id === entry.entryId && detail.failed}
      cut={shape.cut}
      narrow={shape.narrow}
      acts={shape.acts}
      one={one}
      readOnly={readOnly}
      busy={busy.has(entry.entryId) || sweeping}
      focusNote={noteFor === entry.entryId}
      onNoteFocused={() => setNoteFor(null)}
      receipt={<ReviewReceipt workspaceId={workspaceId} entry={entry} canAttach={receipts.canAttach && !readOnly} onAttach={(file) => receipts.attach(entry.entryId, file)} />}
      onRetry={() => setDetailTry((n) => n + 1)}
      onTwin={(id) => showTwin(entry, id)}
      onWrite={(words) => box.write(entry.entryId, words)}
      onNote={(now) => void box.store(entry.entryId, now)}
      onClosing={() => boxRef.current.close(entry.entryId)}
      onUnflag={() => void act('unflag_entry', entry.entryId)}
      onTakeNote={(id, withdrawn) => void takeNote(id, withdrawn)}
      onFlag={() => void flag(entry)}
      onCodeWord={(word) => answerCode(entry, word)}
    />
  );
  const answered = <ReviewAnswered answered={status?.answered ?? []} entries={entries} currency={currency} readOnly={readOnly} busy={busy} onTakeBack={(a: Answered) => takeBack(a.statementId, a.entryId)} />;

  return (
    <section className="rv" aria-labelledby="review-title">
      <SurfaceHeader
        title={t('review.title')}
        titleId="review-title"
        help={<SurfaceHelp surface="Review" />}
        titleAside={
          <span className="rv-aside">
            <MonthPicker period={period} onPeriod={setPeriod} />
            {readOnly ? (
              <span ref={lockedRef} className="rv-state">
                <LockGlyph size={16} />
                {t('review.lockedState')}
              </span>
            ) : (
              <>
                {lockKind === 'soft' && (
                  <span className="rv-state" title={t('review.softClosed', { period: periodLabel })}>
                    <LockGlyph size={16} />
                    {t('review.softState')}
                  </span>
                )}
                {chips
                  .filter((c) => c.count > 0)
                  .map(({ key, count, glyph: Glyph, warn }) => (
                    <button key={key} type="button" className={`rv-chip${warn === true ? ' rv-chip--warn' : ''}`} aria-pressed={chip === key} onClick={() => setChip((c) => (c === key ? null : key))}>
                      <Glyph size={16} />
                      {t(`review.chip.${key}`, { count })}
                    </button>
                  ))}
              </>
            )}
            {phone && acts}
          </span>
        }
        actions={
          <>
            {entries.length > 0 && (searching && !phone ? search : <IconButton icon="search" small name={t('review.search')} context="" aria-expanded={searching} onClick={() => setSearching((s) => !s)} />)}
            {/* A sort left on a column that is hidden now sorts nothing, so it does not light the icon either. */}
            <HeaderFilterButton view={columns.some((c) => c.key === view.state.sort?.key) ? view : { ...view, state: { ...view.state, sort: null } }} />
            {!phone && acts}
            <ReviewGear
              workspaceId={workspaceId}
              currency={currency}
              layout={layout}
              status={status}
              onChecks={async () => {
                setArmed(null);
                await loadRef.current();
              }}
              onFailed={() => setTold(t('review.gear.failed'))}
            />
          </>
        }
      />
      {phone && searching && search}

      {told !== null && <ActionFeedback tone="warn" message={told} onDismiss={() => setTold(null)} dismissLabel={t('review.close')} />}
      {unsaid !== null && (
        <ActionFeedback tone="warn" message={unsaid.words} onDismiss={() => setUnsaid(null)} dismissLabel={t('review.close')}>
          <button type="button" className="btn btn--secondary btn--sm rv-retry" onClick={unsaid.again}>
            {t('review.code.again')}
          </button>
        </ActionFeedback>
      )}
      {box.refused.length > 0 && (
        <ActionFeedback tone="warn" message={box.refused.length === 1 ? t('review.noteRefusedOne') : t('review.noteRefused', { count: box.refused.length })}>
          <button type="button" className="btn btn--secondary btn--sm rv-retry" onClick={box.retry}>
            {t('review.retry')}
          </button>
        </ActionFeedback>
      )}
      {receipts.error !== null && <ActionFeedback tone="error" message={receipts.error} />}
      {receipts.dialog}

      {failed ? (
        <ErrorBanner context="read" onRetry={() => void load()} />
      ) : loading ? (
        <div className="rv-card" role="status" aria-busy="true">
          <span className="visually-hidden">{t('review.loading')}</span>
          {Array.from({ length: 14 }, (_, i) => (
            <div key={i} className="rv-skeleton" aria-hidden="true">
              <span className="rv-bone" />
              <span className="rv-bone" />
              {!phone && <span className="rv-bone" />}
              {!phone && <span className="rv-bone" />}
              <span className="rv-bone" />
            </div>
          ))}
        </div>
      ) : entries.length === 0 ? (
        <div className="rv-card rv-empty">
          <VOCABULARY.calendar.glyph size={24} />
          <p>{t('review.empty')}</p>
        </div>
      ) : one ? (
        <>
          <ReviewOne
            queue={queue}
            current={current}
            ready={detail?.id === currentId && (detail?.detail ?? null) !== null}
            empty={nothing}
            view={view}
            columns={columns}
            currency={currency}
            wholeYear={period.length === 4}
            readOnly={readOnly}
            working={currentId !== null && (busy.has(currentId) || sweeping)}
            landed={committed?.entryId ?? null}
            onGo={setOpenId}
            onApprove={(entry) => void approve(entry)}
            onFlag={(entry) => void flag(entry)}
            onUnflag={(entry) => void act('unflag_entry', entry.entryId)}
            renderOpen={(entry, narrow, parts) => openEntry(entry, { cut: false, narrow, acts: false }, parts)}
          />
          {(status?.answered.length ?? 0) > 0 && <div className="rv-card">{answered}</div>}
        </>
      ) : (
        <ReviewList
          groups={groups}
          empty={nothing}
          foot={answered}
          flat={layout !== 'odd'}
          names={accountNames}
          view={view}
          rowActs={rowActs}
          columns={columns}
          currency={currency}
          narrow={phone}
          wholeYear={period.length === 4}
          readOnly={readOnly}
          canAttach={receipts.canAttach}
          openId={openId}
          selected={picked}
          armed={armed?.seen ?? null}
          busy={busy}
          sweeping={sweeping}
          landed={committed?.entryId ?? null}
          onToggleGroup={(group) => {
            setArmed(null);
            setGroupsOpen((g) => ({ ...g, [group]: !g[group] }));
          }}
          onToggleRow={(id) => setOpenId((open) => (open === id ? null : id))}
          onSelect={(ids, on) =>
            setPicked((old) => {
              const next = new Map(old);
              for (const id of ids) {
                const now = entries.find((e) => e.entryId === id);
                if (on && now !== undefined) next.set(id, now.seen);
                else next.delete(id);
              }
              return next;
            })
          }
          onArm={() => {
            setGroupsOpen((g) => ({ ...g, calm: true }));
            setOpenId(null);
            const calm = groups.find((g) => g.group === 'calm')?.rows ?? [];
            setArmed({ seen: seenOf(calm), known: new Set(entries.map((e) => e.entryId)) });
          }}
          onDisarm={() => setArmed(null)}
          onApproveShown={() => {
            // Those still open and on the screen, with what was seen when they were laid open. One a filter hides stays out.
            if (armed !== null) void approveShown(new Map([...armed.seen].filter(([id]) => shown.some((e) => e.entryId === id && e.status === 'open'))), armed.known);
          }}
          onApprove={(entry) => void approve(entry)}
          onFlag={(entry) => void flag(entry)}
          onUnflag={(entry) => void act('unflag_entry', entry.entryId)}
          onNote={(entry) => {
            setOpenId(entry.entryId);
            setNoteFor(entry.entryId);
          }}
          onAttach={(entry, file) => receipts.attach(entry.entryId, file)}
          renderOpen={(entry, cut, narrow, acts) => openEntry(entry, { cut, narrow, acts })}
        />
      )}
      {toast !== null && (
        <p className="rv-toast" role="status">
          {toast.words}
          {toast.undo !== undefined && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={toast.undo}>
              {t('review.undo')}
            </button>
          )}
        </p>
      )}
    </section>
  );
}

export default Review;
