/**
 * The Journal (A02, the owner's pick of 22.12.2026: «Build A with C»): what was booked, as a day book. The entries of one
 * period stand under their day, newest first, drafts on top; the second layout in the gear puts equal ones together. A
 * booking opens below its row (`EntryInline`), a draft or a new one is composed in the drawer. The engine counts, filters
 * and sums (`journal_summary`); the page only draws. Period, search and layout are ways of looking and store nothing in
 * the books. A posted booking is immutable: correcting is reversing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePageParams } from '../../lib/addressState';
import { HeaderFilterButton, useHeaderFilter, type HeaderColumn, type HeaderValueEntry } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { PageViewMenu } from '../../components/PageViewMenu';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, useI18n } from '../../i18n';
import { bookToday } from '../../lib/bookDay';
import { CAP, useCan } from '../../lib/capabilities';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { registerMountedTable, useColumnWidths } from '../../lib/columnWidths';
import { valueState } from '../../lib/headerQuery';
import { useCommitAck } from '../../lib/motion';
import { usePref } from '../../lib/prefs';
import { parseSingleArtifact, saveArtifact } from '../Review/model';
// G13: the archive of a former system, a hard partition with its own reads and rows.
import { bookingWarnings } from './bookingWarnings';
import { ArchiveTab } from './ArchiveTab';
import { EntryDrawer } from './EntryDrawer';
import { EntryInline, useJournalRefs } from './EntryInline';
import { JournalList, type ColumnKey } from './JournalList';
import { kindWords } from './words';
import { PeriodChip, usePeriodLabel } from './PeriodChip';
import { ACCOUNT_NAMES_PREF, type AccountNames } from '../../lib/accountNames';
import { linesOf } from './listModel';
import { inPeriod, periodOf, samePeriod, type Period, type PeriodStart } from './period';
import { useAttach } from './useAttach';
import { useJournal } from './useJournal';
import { useHasRoom, usePhone } from './usePhone';
import { useToast } from './useToast';
import type { DrawerMode, JournalEntry, JournalHeadValues } from './types';
import './Journal.css';
import './JournalPage.css';

const TABLE = 'journal.list';
const COLUMNS: readonly ColumnKey[] = ['date', 'number', 'text', 'debit', 'credit', 'receipt', 'amount'];
const VIEW_KEYS = ['journal.layout', 'journal.account_names', 'journal.reversed', 'journal.entry_open', 'journal.order', 'journal.account_columns', 'journal.receipt_column'];
const FOLDED_KEYS = [...VIEW_KEYS.slice(0, 2), 'journal.fold_from', ...VIEW_KEYS.slice(2)];
/** What a link to the drafts says; the three go together. */
const DRAFT_KEYS = ['status', 'from', 'to'];
/** A day of the address; anything else counts as not said. */
const dayIn = (params: URLSearchParams, key: string): string | null => {
  const day = params.get(key) ?? '';
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
};
const toggled = (set: ReadonlySet<string>, key: string): ReadonlySet<string> => {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
};

export function Journal() {
  const workspaceId = useWorkspaceId();
  const { t } = useI18n();
  if (workspaceId === null) {
    return (
      <section aria-labelledby="journal-title">
        <SurfaceHeader title={t('journal.title')} titleId="journal-title" />
        <NoWorkspaceState body={t('journal.noWorkspaceHint')} />
      </section>
    );
  }
  return <JournalPage key={workspaceId} workspaceId={workspaceId} />;
}

interface Drawer {
  mode: DrawerMode;
  entryId?: string;
  vorlageId?: string;
  date?: string;
}

/** The list's text, number and amount beside a panel of 360 px. */
const PANEL_NEEDS = 760;

function JournalPage({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const client = useClient();
  const phone = usePhone();
  const today = bookToday();
  const [params, setParams] = usePageParams();
  const canPost = useCan(CAP.post);
  const canExport = useCan(CAP.export);
  const canReadContent = useCan(CAP.readFileContent);
  const canSeeFiles = useCan(CAP.readMasterData) && canReadContent;

  const [layout] = usePref<string>('journal.layout');
  const [names] = usePref<AccountNames>(ACCOUNT_NAMES_PREF);
  const [foldFromPref] = usePref<string>('journal.fold_from');
  const [reversed] = usePref<string>('journal.reversed');
  const [placement] = usePref<string>('journal.entry_open');
  const [order] = usePref<string>('journal.order');
  const [periodStart] = usePref<PeriodStart>('journal.period_start');
  const [accountColumns] = usePref<string>('journal.account_columns');
  const [receiptColumn] = usePref<string>('journal.receipt_column');

  const account = params.get('account');
  // `/journal?status=draft&to=2026-11-30` (the month end): the drafts up to that day and nothing else. Without a status, from and to are the period.
  const onlyDrafts = params.get('status') === 'draft';
  const linkedFrom = dayIn(params, 'from');
  const linkedTo = dayIn(params, 'to');
  const linked = !onlyDrafts && linkedFrom !== null && linkedTo !== null && linkedFrom <= linkedTo ? `${linkedFrom}/${linkedTo}` : null;
  const [picked, setPeriod] = useState<Period | null>(null);
  const period = picked ?? (linked !== null ? { from: linked.slice(0, 10), to: linked.slice(11) } : periodOf(account !== null ? 'year' : periodStart, today));
  // A link that names a period counts also while the page is open on another one.
  useEffect(() => {
    if (linked !== null) setPeriod(null);
  }, [linked]);
  const [q, setQ] = useState('');
  const [searching, setSearching] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(new Set());
  const [archive, setArchive] = useState(false);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [writtenId, setWrittenId] = useState<string | null>(null);
  const [receiptNonce, setReceiptNonce] = useState(0);
  const { say, toast } = useToast();
  const missed = useCallback(() => say(t('journal.said.moreFailed')), [say, t]);
  const label = usePeriodLabel();

  // --- the heads: their value lists and counts come from the answer, which they themselves ask for ------------------
  const values = useRef<JournalHeadValues | null>(null);
  const [currency, setCurrency] = useState('CHF');
  const heads = useMemo(() => columnsOf(t, currency), [t, currency]);
  const { view } = useHeaderFilter<JournalEntry>([], heads, {
    id: TABLE,
    mode: 'server',
    defaultSort: { key: 'date', dir: order === 'oldest' ? 'asc' : 'desc' },
    valuesOf: (key, state) => valuesOf(key, state.filters[key] ?? '', values.current, t),
    countOf: (key, src) => (key === 'amount' ? (values.current?.amount.find((v) => v.value === src.replace(/'/g, ''))?.count ?? 0) : null),
  });

  const folded = layout === 'folded';
  const answers = useJournal(
    workspaceId,
    { period, q, head: view.state, foldFrom: folded ? Number(foldFromPref) : 0, hideReversed: reversed === 'hide', oldestFirst: order === 'oldest', account, onlyDrafts: onlyDrafts ? { from: linkedFrom, to: linkedTo } : null },
    openFolds,
    missed,
  );
  const { state, folds, reload } = answers;
  const answer = state.kind === 'ok' ? state.answer : null;
  if (answer !== null) values.current = answer.values;
  if (answer !== null && answer.baseCurrency !== currency) setCurrency(answer.baseCurrency);

  const narrowed = q.trim() !== '' || view.activeCount > 0 || account !== null || onlyDrafts;
  const onlySearch = view.activeCount === 0 && account === null && !onlyDrafts;
  const byDay = !folded && view.state.sort === null;
  const [bodyRef, hasRoom] = useHasRoom(PANEL_NEEDS);
  // Without room for a list and a panel the booking opens below its row, whatever was chosen.
  const beside = placement === 'side' && !phone && hasRoom;
  const items = answer?.items;
  const lines = useMemo(
    () =>
      answer === null
        ? []
        : linesOf({ items: answer.items, itemCount: answer.itemCount, drafts: answer.drafts, days: answer.days, byDay, everyDate: view.state.sort !== null && view.state.sort.key !== 'date', closed, openFolds: answers.folding ? openFolds : new Set(), foldRows: folds, names: beside && openId !== null ? 'number' : names, openEntryId: beside ? null : openId }),
    [answer, answers.folding, byDay, view.state.sort, closed, openFolds, folds, names, openId, beside],
  );
  useCommitAck(writtenId, lines);
  const openRow = useMemo(() => {
    for (const line of lines) if (line.t === 'entry' && line.entry.id === openId) return line.entry;
    return null;
  }, [lines, openId]);
  const [refs, readRefs] = useJournalRefs(workspaceId, openId);

  // --- standing on one booking: from the address, from its other half, after it was written ------------------------
  const [sought, setSought] = useState<string | null>(null);
  const seeks = useRef(0);
  const seek = useCallback(
    async (entryId: string) => {
      seeks.current += 1;
      const mine = seeks.current;
      const { body } = await client.call('get_entry', { workspaceId, entryId });
      // The last address counts, whichever answers first.
      if (mine !== seeks.current) return;
      setArchive(false);
      if (isErr(body)) {
        setDrawer((held) => held ?? { mode: 'view', entryId });
        return;
      }
      const entry = body.entry as unknown as JournalEntry;
      if (entry.status !== 'posted') {
        setDrawer((held) => held ?? { mode: 'edit', entryId });
        return;
      }
      setPeriod((held) => {
        const now = held ?? period;
        return inPeriod(now, entry.date) ? now : periodOf('month', entry.date);
      });
      setSought(entryId);
      setOpenId(entryId);
    },
    // The period is where the page stands when the jump starts; a later one does not jump again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, workspaceId],
  );
  // The booking is not among the rows that came (behind a filter, in a fold, on a later page): its fold opens, else it shows on its own.
  useEffect(() => {
    if (sought === null || state.kind !== 'ok') return;
    if (openRow?.id === sought) {
      const at = sought;
      setSought(null);
      window.requestAnimationFrame(() => document.querySelector(`[data-entry="${CSS.escape(at)}"]`)?.scrollIntoView?.({ block: 'center' }));
      return;
    }
    const waiting = window.setTimeout(() => {
      setSought(null);
      setOpenId(null);
      setDrawer((held) => held ?? { mode: 'view', entryId: sought });
    }, 1200);
    return () => window.clearTimeout(waiting);
  }, [sought, state, openRow]);
  const [arrival, setArrival] = useState<{ entry: string } | Drawer | null>(null);
  // Every arrival counts, also while the page is already open: a link elsewhere in the Studio changes only the address.
  useEffect(() => {
    const entry = params.get('entry') ?? params.get('entryId') ?? params.get('focus');
    const vorlage = params.get('vorlage');
    if (entry !== null) setArrival({ entry });
    else if (vorlage !== null || params.get('new') === '1') setArrival({ mode: 'create', ...(vorlage !== null ? { vorlageId: vorlage } : {}), ...(params.get('date') !== null ? { date: params.get('date') as string } : {}) });
    else return;
    setParams((old) => {
      const next = new URLSearchParams(old);
      for (const key of ['entry', 'entryId', 'focus', 'vorlage', 'date', 'new']) next.delete(key);
      return next;
    }, { replace: true });
  }, [params, setParams]);
  // A drawer that is open goes first, and asks before typed input is lost: what it holds is never saved over another booking.
  useEffect(() => {
    if (arrival === null || drawer !== null) return;
    setArrival(null);
    if ('entry' in arrival) void seek(arrival.entry);
    else setDrawer(arrival);
  }, [arrival, drawer, seek]);
  useEffect(() => {
    if (account !== null || onlyDrafts || linked !== null) setArchive(false);
  }, [account, onlyDrafts, linked]);

  // --- what a press does ------------------------------------------------------------------------------------------
  const open = useCallback((entry: JournalEntry) => setOpenId((held) => (held === entry.id ? null : entry.id)), []);
  const written = useCallback(
    (said: string, at: string | null, undo?: () => void) => {
      say(said, undo);
      setWrittenId(at);
      if (at === null) setOpenId(null);
      reload();
    },
    [reload, say],
  );
  const attached = useCallback(
    (entryId: string) => {
      setReceiptNonce((n) => n + 1);
      written(t('journal.said.attached'), entryId);
    },
    [t, written],
  );
  const attach = useAttach(workspaceId, attached);
  const picker = useRef<HTMLInputElement | null>(null);
  const attachTo = useRef<string | null>(null);
  const attachToRow = (entry: JournalEntry): void => {
    attachTo.current = entry.id;
    picker.current?.click();
  };
  /** Takes away what the address narrows the list by; what is returned puts it back. */
  const widen = (...keys: string[]): (() => void) => {
    const held = new URLSearchParams(params);
    const next = new URLSearchParams(params);
    for (const key of keys) next.delete(key);
    setParams(next, { replace: true });
    return () => setParams(held, { replace: true });
  };
  const clearAll = () => {
    const before = { q, state: view.state };
    setQ('');
    setSearching(false);
    view.replaceState({ filters: {}, sort: view.state.sort });
    const back = account !== null || onlyDrafts ? widen('account', ...(onlyDrafts ? DRAFT_KEYS : [])) : null;
    say(t('journal.said.cleared'), () => {
      setQ(before.q);
      setSearching(before.q !== '');
      view.replaceState(before.state);
      back?.();
    });
  };
  const runExport = async () => {
    const { body } = await client.call('export_journal', { workspaceId, from: period.from, to: period.to, format: 'csv' });
    const result = isErr(body) ? null : parseSingleArtifact(body);
    if (result === null) say(t('journal.said.exportFailed'));
    else for (const artifact of result.artifacts) saveArtifact(artifact);
  };
  // Escape leaves the innermost thing first: a popover and a field take it before it reaches the page.
  useEffect(() => {
    if (openId === null) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || drawer !== null) return;
      const row = document.querySelector<HTMLElement>(`[data-entry="${CSS.escape(openId)}"] .jl-text`);
      setOpenId(null);
      row?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openId, drawer]);

  // --- drawing ----------------------------------------------------------------------------------------------------
  const widthKeys = useMemo(() => [...COLUMNS], []);
  const widths = useColumnWidths(TABLE, widthKeys);
  useEffect(() => (phone ? undefined : registerMountedTable(TABLE)), [phone]);
  const columns = COLUMNS.filter((c) => (c === 'date' ? !byDay : c === 'debit' || c === 'credit' ? accountColumns !== 'hide' : c === 'receipt' ? receiptColumn !== 'hide' : true));
  const detail =
    openRow === null ? null : (
      <EntryInline
        key={openRow.id}
        workspaceId={workspaceId}
        row={openRow}
        refs={refs}
        onReadRefs={readRefs}
        panel={beside}
        phone={phone}
        canPost={canPost}
        receiptNonce={receiptNonce}
        onAttach={attach.can && openRow.status === 'posted' ? (file) => void attach.attach(openRow.id, file) : null}
        onJump={(id) => void seek(id)}
        onEdit={() => setDrawer({ mode: 'edit', entryId: openRow.id })}
        onClose={() => setOpenId(null)}
        onWritten={written}
      />
    );
  const nothing = answer !== null && answer.draftsAlone === onlyDrafts && items?.length === 0 && (answer.drafts.length === 0 || !narrowed);
  const empty = !nothing ? null : narrowed ? (
    <div className="jl-empty">
      <h2>{t('journal.noMatch')}</h2>
      <button type="button" className="btn btn--secondary btn--sm" onClick={clearAll}>{t(onlySearch ? 'journal.clearSearch' : 'journal.clearFilter')}</button>
    </div>
  ) : (
    <div className="jl-empty"><h2>{t(samePeriod(period, periodOf('month', period.from)) || samePeriod(period, periodOf('quarter', period.from)) ? 'journal.empty' : samePeriod(period, periodOf('year', period.from)) ? 'journal.emptyYear' : 'journal.emptyRange', { period: label(period) })}</h2></div>
  );
  const denied = state.kind === 'error' && state.error.error === 'permission_denied';
  const counted = answer === null || archive ? undefined : answer.count;
  const newEntry = (
    <button type="button" className="btn btn--primary" onClick={() => setDrawer({ mode: 'create' })} disabled={!canPost} title={canPost ? undefined : t('entry.requiresBookkeeper')}>
      {t('journal.newEntry')}
    </button>
  );
  const search = searching ? (
    <SearchField
      value={q}
      onChange={setQ}
      onClose={() => {
        setQ('');
        setSearching(false);
      }}
    />
  ) : null;
  const chips = (
    <span className="jl-asides">
      {!onlyDrafts && <PeriodChip period={period} today={today} onChange={setPeriod} />}
      {account !== null && (
        <span className="jl-chip jl-chip--set">
          {t('journal.accountChip', { number: account })}
          <IconButton icon="close" small context={account} onClick={() => widen('account')} />
        </span>
      )}
      {onlyDrafts && (
        <span className="jl-chip jl-chip--set">
          {linkedTo === null ? t('journal.drafts') : t('journal.draftsChip', { date: formatDate(linkedTo) })}
          <IconButton icon="close" small context={t('journal.drafts')} onClick={() => widen(...DRAFT_KEYS)} />
        </span>
      )}
      {search}
      {phone && !searching && <span className="surface-header-actions">{newEntry}</span>}
    </span>
  );
  const actions = archive ? (
    <button type="button" className="btn btn--secondary" onClick={() => setArchive(false)}>{t('journal.tab.live')}</button>
  ) : (
    <>
      {!searching && <IconButton icon="search" context={t('journal.title')} onClick={() => setSearching(true)} />}
      {phone && <HeaderFilterButton view={view} />}
      <OverflowMenu
        label={t('journal.more')}
        items={[
          ...(canExport && !onlyDrafts ? [{ key: 'export', label: t('journal.export'), onSelect: () => void runExport() }] : []),
          { key: 'archive', label: t('journal.archive'), onSelect: () => setArchive(true) },
        ]}
      />
      <PageViewMenu keys={folded ? FOLDED_KEYS : VIEW_KEYS} allHref="/my-settings?area=journal" fit />
      {!phone && newEntry}
    </>
  );

  return (
    <section aria-labelledby="journal-title" className="journal-page">
      <SurfaceHeader
        title={archive ? t('journal.archive') : t('journal.title')}
        titleId="journal-title"
        help={<SurfaceHelp surface="Journal" />}
        {...(counted !== undefined ? { count: counted } : {})}
        {...(answer !== null && narrowed && !onlyDrafts ? { countOf: answer.total } : {})}
        titleAside={archive || denied ? undefined : chips}
        actions={denied ? undefined : actions}
      />
      {archive ? (
        <ArchiveTab workspaceId={workspaceId} />
      ) : state.kind === 'error' && denied ? (
        <PermissionDenied refusal={state.error} />
      ) : state.kind === 'error' ? (
        <div className="jl-card">
          <div className="jl-empty" role="alert" data-error={state.error.error}>
            <h2>{t('journal.failed')}</h2>
            <p>{t('journal.failedWhy')}</p>
            <button type="button" className="btn btn--secondary btn--sm" onClick={answers.retry}>{t('journal.again')}</button>
          </div>
        </div>
      ) : state.kind === 'loading' ? (
        <div className="jl-card jl-card--waiting"><Skeleton rows={8} height={20} /></div>
      ) : (
        <>
          {attach.error !== null && <ErrorBanner error={attach.error} />}
          <div ref={bodyRef} className={beside && detail !== null ? 'jl-body jl-body--side' : 'jl-body'} aria-busy={answers.asking || undefined}>
            <JournalList
              lines={lines}
              view={view}
              columns={columns}
              widths={widths}
              phone={phone}
              currency={currency}
              year={period.to.slice(0, 4)}
              years={period.from.slice(0, 4) !== period.to.slice(0, 4)}
              byDay={byDay}
              openId={openId}
              opened={beside ? null : detail}
              writtenId={writtenId}
              filtered={narrowed}
              empty={empty}
              onOpen={open}
              onToggleGroup={(key) => setClosed((held) => toggled(held, key))}
              onToggleFold={(key) => setOpenFolds((held) => toggled(held, key))}
              onMore={(fold) => void answers.more(fold)}
              canSeeFiles={canSeeFiles}
              onAttach={attach.can ? attachToRow : null}
              onClearFilters={clearAll}
            />
            {beside && detail}
          </div>
        </>
      )}
      <input
        ref={picker}
        type="file"
        hidden
        accept="application/pdf,image/*"
        aria-label={t('journal.attach')}
        onChange={(event) => {
          const file = event.target.files?.[0];
          const to = attachTo.current;
          event.target.value = '';
          if (file !== undefined && to !== null) void attach.attach(to, file);
        }}
      />
      {attach.dialog}
      {toast}
      {drawer !== null && (
        <EntryDrawer
          key={JSON.stringify(drawer)}
          leaving={arrival !== null}
          onStay={() => setArrival(null)}
          mode={drawer.mode}
          {...(drawer.entryId !== undefined ? { entryId: drawer.entryId } : {})}
          {...(drawer.vorlageId !== undefined ? { initialVorlageId: drawer.vorlageId } : {})}
          {...(drawer.date !== undefined ? { initialDate: drawer.date } : {})}
          canPost={canPost}
          // Only its own: an answer that comes late never closes the drawer that stands there by then.
          onClose={() => setDrawer((held) => (held === drawer ? null : held))}
          onWritten={(id, answer) => {
            const warned = bookingWarnings(answer, t);
            if (warned !== '') say(warned);
            // The drawer closes itself: it stays when the receipt could not be linked, with the way to try again.
            setWrittenId(id ?? null);
            reload();
          }}
        />
      )}
    </section>
  );
}

function SearchField({ value, onChange, onClose }: { value: string; onChange: (q: string) => void; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <label className="jl-search">
      <input
        type="text"
        role="searchbox"
        value={value}
        autoFocus
        aria-label={t('journal.search')}
        placeholder={t('journal.searchIn')}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          onClose();
        }}
      />
      <IconButton icon="close" small name={t('journal.searchClose')} context="" onClick={onClose} />
    </label>
  );
}

type T = (key: string, params?: Record<string, string | number>) => string;

/** `kind:invoice, !kind:payment_in` in words; null for anything that was typed. */
function kindsInWords(src: string, t: T): string | null {
  const terms = src.split(',').map((x) => x.trim()).filter((x) => x !== '');
  if (terms.length === 0 || !terms.every((x) => /^!?kind:[a-z_]+$/.test(x))) return null;
  return terms.map((x) => (x.startsWith('!') ? t('journal.not', { what: kindWords(t, x.slice(6)) }) : kindWords(t, x.slice(5)))).join(', ');
}
const RECEIPT_WORDS: Readonly<Record<string, string>> = { present: 'journal.receiptThere', missing: 'journal.missing' };
function receiptInWords(src: string, t: T): string | null {
  const term = src.trim();
  const key = RECEIPT_WORDS[term.replace(/^!/, '')];
  return key === undefined ? null : term.startsWith('!') ? t('journal.not', { what: t(key) }) : t(key);
}

function columnsOf(t: T, currency: string): readonly HeaderColumn<JournalEntry>[] {
  // The engine filters and sorts; `value` only says what kind of thing the column holds.
  const side = (key: 'debit' | 'credit'): HeaderColumn<JournalEntry> => ({ key, label: t(`entry.${key}`), kind: 'account', value: () => null });
  return [
    { key: 'date', label: t('entry.date'), kind: 'date', value: (e) => e.date },
    { key: 'number', label: t('journal.columns.number'), kind: 'number', align: 'end', value: (e) => e.number ?? '' },
    { key: 'text', label: t('journal.columns.entry'), kind: 'text', value: (e) => e.description ?? '', chosenText: (src) => kindsInWords(src, t) },
    side('debit'),
    side('credit'),
    { key: 'receipt', label: t('journal.columns.receipt'), kind: 'text', value: () => '', chosenText: (src) => receiptInWords(src, t) },
    {
      key: 'amount', label: t('journal.columns.amount', { currency }), kind: 'amount', align: 'end', value: () => null,
      quick: [['<100', t('headerFilter.quickUnder')], ["100..1'000", t('headerFilter.quickBetween')], [">1'000", t('headerFilter.quickOver')], [`!${currency}`, t('headerFilter.quickForeign')]],
    },
  ];
}

/** A head's value list out of the engine's counts. Null where the head has none of its own (a date, a number). */
function valuesOf(key: string, src: string, values: JournalHeadValues | null, t: T): HeaderValueEntry[] | null {
  if (values === null) return [];
  const entry = (value: string, text: string, count: number, order: string | number): HeaderValueEntry => ({ bucket: { key: value, label: text, text, order }, count, state: valueState(src, value) });
  if (key === 'text') return values.text.map((v) => ({ v, words: kindWords(t, v.value) })).sort((a, b) => a.words.localeCompare(b.words, 'de-CH')).map(({ v, words }) => entry(`kind:${v.value}`, words, v.count, words));
  if (key === 'debit' || key === 'credit') return values[key].map((v) => entry(v.value, `${v.value} ${v.label ?? ''}`.trim(), v.count, v.value));
  if (key === 'receipt') {
    // Attached here or on what it was booked from: either way there is a receipt.
    const of = (...states: string[]): number => values.receipt.reduce((n, v) => n + (states.includes(v.value) ? v.count : 0), 0);
    return [entry('missing', t('journal.missing'), of('missing'), 0), entry('present', t('journal.receiptThere'), of('attached', 'source'), 1)].filter((e) => e.count > 0 || e.state !== '');
  }
  return [];
}

export default Journal;
