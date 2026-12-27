/**
 * A08 and F01, Berichte (`/reports`): the shelf (the owner's pick B of 22.12.2026). The four statements of the close
 * and the workspace's own reports stand on the left; the one that is open stands beside them with its period, its
 * comparison and the act that saves it. A phone carries the shelf as one button above the report.
 *
 * TWO LAYOUTS (`reports.page_layout`, D311): the shelf, and «Reiter» (the option A): the statements as tabs above the
 * sheet with the own reports as a fifth. Same address, same reads, same acts; only where they stand differs.
 *
 * ONE PARAMETER SET. The address holds the report, its dates, its comparison and its account, and nothing else holds
 * them: the read, the exported file and a saved report all take the same input (`statementInput`, R32). `?saved=` opens
 * a saved report with the dates it means TODAY; a date in the address beside it wins, because somebody changed it.
 *
 * EVERY FIGURE COMES FROM THE ENGINE (INV-9), the differences and the newest bookings of a line too. Saving stores
 * settings, never a figure.
 *
 * STATES. No chart of accounts, no right, a failed read, a reversed period and an unknown account each say so in the
 * report's own place, and the shelf stays usable beside them. Nothing is shown as 0.00 while it is still being read.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCan } from '../../lib/capabilities';
import { useLandingTab } from '../../lib/page-access';
import { usePref } from '../../lib/prefs';
import { newEntryHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useI18n, useT } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { IconButton } from '../../components/IconButton';
import { PageExplain } from '../../components/PageExplain';
import type { PageExplainKey } from '../../components/pageExplains';
import { Modal } from '../../components/Modal';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';
import { Tabs } from '../../components/Tabs';
import { Tooltip } from '../../components/Tooltip';
import { ChevronDownGlyph, ClockGlyph, CompareGlyph, FileGlyph, ListGlyph, SaveViewGlyph } from '../../components/icons';
import { VOCABULARY } from '../../components/icons/vocabulary';
import { ErrorBanner, NoWorkspaceState, Skeleton } from '../../components/states';
import {
  COMPARE_PRESETS,
  fiscalYearStartFor,
  isIsoDate,
  movingRuleFor,
  resolvePeriod,
  statementInput,
  type ComparePreset,
  type DateRange,
  type PeriodSpan,
} from '../../../../src/core/reports/statementPeriod.js';
import { prefDef } from '../../../../src/core/customization/prefDefs/index.js';
import { EntryDrawer } from '../Journal/EntryDrawer';
import { AccountPicker } from './AccountPicker';
import { BalanceSheet } from './BalanceSheet';
import { InPlace, ScheduleCard, type Enqueue } from './Cards';
import { HistoryCard } from './HistoryCard';
import { KeptPart } from './KeptPart';
import { NameField } from './NameField';
import { GeneralLedger } from './GeneralLedger';
import { IncomeStatement } from './IncomeStatement';
import { ListReport } from './ListReport';
import { Mismatch } from './Mismatch';
import { PeriodMenu, periodWords } from './PeriodMenu';
import { OwnReports } from './OwnReports';
import { NewListMenu, SHELF_TABS, Shelf, TAB_LABEL } from './Shelf';
import { TrialBalance } from './TrialBalance';
import { CardButton, type NegativeFigures, NegativeFiguresContext, shortDay } from './parts';
import { PHONE, WIDE, WIDE_TABS, useMedia } from './useMedia';
import { TAB_FOR_VERB, freeName, named, once, parseSavedReports, parseSources, ruleName, ruleWords, scheduleWords, toggledColumns, type ListSource, type SavedReport } from './saved';
import {
  COMPARE_LABEL,
  VERB_FOR_TAB,
  artifactBlob,
  comparePresetFrom,
  defaultPeriod,
  hasCloseEntry,
  namePeriod,
  parseArtifact,
  parseBalanceSheet,
  parseGeneralLedger,
  parseIncomeStatement,
  parsePickerAccounts,
  parseTrialBalance,
  reconciledKey,
  tabFrom,
  todayIso,
  type BalanceSheetView,
  type GeneralLedgerView,
  type IncomeStatementView,
  type PickerAccount,
  type ReportTab,
  type TrialBalanceView,
} from './model';
import './Reports.css';

type Loaded =
  | { tab: 'trial'; view: TrialBalanceView }
  | { tab: 'balance'; view: BalanceSheetView }
  | { tab: 'income'; view: IncomeStatementView }
  | { tab: 'ledger'; view: GeneralLedgerView };

/** How a read ended when it brought no statement. */
type Trouble = { kind: 'needsChart' | 'accountMissing' } | { kind: 'failed'; error: Err };

/**
 * A reply the report parser could not read. The engine answered `ok`, so no code came back; the
 * mismatch between what it sent and what this surface expects is a defect by definition, and naming
 * it as `unexpected_error` (a defect-shaped code) is what lets the banner offer to report it.
 */
const UNREADABLE_REPLY: Err = { ok: false, error: 'unexpected_error' };

/** The tab of the own reports in the layout «Reiter», as the address names it. */
const OWN = 'own';
/** What the address may name: with any of them the person chose what to see. */
const ADDRESS_KEYS = ['report', 'saved', 'asOf', 'from', 'to', 'compare', 'account'] as const;

type PageLayout = 'shelf' | 'tabs';

/** How long «gespeichert» and its Rückgängig stay. */
const TOAST_MS = 8000;

const NO_LOCKS: ReadonlySet<string> = new Set();

/** The page's state as the address holds it. */
interface ViewState {
  tab: ReportTab;
  from: string;
  to: string;
  compare: ComparePreset;
  account: string | null;
  saved: string | null;
}

function parseStatement(tab: ReportTab, body: Record<string, unknown>): Loaded | null {
  if (tab === 'trial') {
    const view = parseTrialBalance(body);
    return view === null ? null : { tab, view };
  }
  if (tab === 'balance') {
    const view = parseBalanceSheet(body);
    return view === null ? null : { tab, view };
  }
  if (tab === 'income') {
    const view = parseIncomeStatement(body);
    return view === null ? null : { tab, view };
  }
  const view = parseGeneralLedger(body);
  return view === null ? null : { tab, view };
}

const DownloadGlyph = VOCABULARY.download.glyph;

/** Hand the bytes to the browser. */
function download(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}


export function Reports() {
  const t = useT();
  const workspaceId = useWorkspaceId();
  // Asked before anything else: without a book there is no day to call today (`lib/bookDay`).
  if (workspaceId === null) return <NoWorkspaceState body={t('reports.empty.noWorkspaceHint')} />;
  return <ReportsPage key={workspaceId} workspaceId={workspaceId} />;
}

function ReportsPage({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  // A24: the entry drawer offers Reverse, so it needs the same answer the Journal reads.
  const canPost = useCan(CAP.post);
  const canSave = useCan(CAP.reportsWrite);
  const canRun = useCan(CAP.reportsRun);
  const [params, setParams] = usePageParams();
  const phone = useMedia(PHONE);
  const [ownStart, setOwnStart] = usePref<string>('reports.start');
  const [ownZero, setOwnZero] = usePref<string>('reports.zero_lines');
  const [ownLayout, setOwnLayout] = usePref<string>('reports.page_layout');
  /** What an admin set for the company; null until it is read. */
  const [book, setBook] = useState<ReadonlyMap<string, unknown> | null>(null);
  // The person's own choice, else the company's, else the default (the first value).
  const chosen = <T extends string>(own: string | null | undefined, key: string, values: readonly [T, ...T[]]): T => {
    const value = own === null || own === undefined || own === 'workspace' ? book?.get(key) : own;
    return values.find((v) => v === value) ?? values[0];
  };
  const layout = chosen<PageLayout>(ownLayout, 'reports.layout', ['shelf', 'tabs']);
  const start = chosen<'balance' | 'income' | 'trial'>(ownStart, 'reports.start_default', ['balance', 'income', 'trial']);
  const zeroLines = chosen<'show' | 'hide'>(ownZero, 'reports.zero_lines_default', ['show', 'hide']);
  const hideZero = zeroLines === 'hide';
  const closingTotal = chosen<'files' | 'page'>(null, 'reports.closing_total', ['files', 'page']) === 'page';
  const negativeFigures = chosen<NegativeFigures>(null, 'reports.negative_figures', ['loss', 'sign', 'ink']);
  const tabbed = layout === 'tabs';

  const [fiscalYearStart, setFiscalYearStart] = useState<string | null>(null);
  const [baseCurrency, setBaseCurrency] = useState<string | null>(null);
  const [locked, setLocked] = useState<ReadonlySet<string>>(NO_LOCKS);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  /** The address the answer on the page belongs to; anything else on the page is still being read. */
  const [answered, setAnswered] = useState<string | null>(null);
  const asking = useRef(0);
  const [reading, setReading] = useState(true);
  const [trouble, setTrouble] = useState<Trouble | null>(null);

  const [accounts, setAccounts] = useState<PickerAccount[] | null>(null);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [accountsFailed, setAccountsFailed] = useState(false);

  const [reports, setReports] = useState<SavedReport[] | null>(null);
  const [sources, setSources] = useState<ListSource[]>([]);
  const [shelfFailed, setShelfFailed] = useState(false);
  /** Without the right to read them there are no own reports to offer, on the shelf or as a tab. */
  const [ownDenied, setOwnDenied] = useState(false);

  const [card, setCard] = useState<'name' | 'schedule' | 'history' | null>(null);
  /** The report whose name was only proposed: its field opens with the name selected. */
  const [fresh, setFresh] = useState<string | null>(null);
  /** Changes of own reports go out one after the other, so the last one typed is the last one stored. */
  const line = useRef<Promise<unknown>>(Promise.resolve());
  const waitingChanges = useRef(0);
  /** Counts the changes made here: a shelf that was asked for before the last one is out of date and is dropped. */
  const changesMade = useRef(0);
  const enqueue = useCallback<Enqueue>((work) => {
    waitingChanges.current += 1;
    changesMade.current += 1;
    const done = line.current.then(work).finally(() => {
      waitingChanges.current -= 1;
    });
    line.current = done.catch(() => undefined);
    return done;
  }, []);
  const [busy, setBusy] = useState(false);
  /** Counts the states written, so an open history reads again; `back` counts the ways back, so an open schedule does. */
  const [stamp, setStamp] = useState(0);
  const [back, setBack] = useState(0);
  const [removing, setRemoving] = useState<{ report: SavedReport; error: string | null } | null>(null);
  const [exportFailed, setExportFailed] = useState<'pdf' | 'csv' | null>(null);
  const [toast, setToast] = useState<{ words: string; undo: (() => Promise<void>) | null } | null>(null);

  // --- what is read once ------------------------------------------------------------------------------

  useEffect(() => {
    let live = true;
    void (async () => {
      const response = await client.call('get_company_profile', { workspaceId });
      if (!live) return;
      const profile = isErr(response.body) ? null : (response.body.profile as Record<string, unknown> | undefined);
      setFiscalYearStart(typeof profile?.fiscalYearStart === 'string' ? profile.fiscalYearStart : '01-01');
      setBaseCurrency(typeof profile?.baseCurrency === 'string' ? profile.baseCurrency : null);
    })();
    // The company's settings; without the answer their defaults hold.
    void (async () => {
      const response = await client.call('settings_list', { workspaceId });
      if (!live) return;
      const rows = isErr(response.body) ? [] : ((response.body as unknown as { settings?: readonly { key?: unknown; value?: unknown }[] }).settings ?? []);
      setBook(new Map(rows.map((row) => [String(row.key), row.value])));
    })();
    // The lock is a sign on the period, not a condition of the page: without the answer there is no sign.
    void (async () => {
      const response = await client.call('list_period_locks', { workspaceId });
      if (!live || isErr(response.body)) return;
      const rows = (response.body as unknown as { locks?: readonly { period?: unknown }[] }).locks ?? [];
      setLocked(new Set(rows.map((row) => row.period).filter((p): p is string => typeof p === 'string')));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const loadAccounts = useCallback(async () => {
    setAccountsLoading(true);
    setAccountsFailed(false);
    const response = await client.call('list_accounts', { workspaceId, includeArchived: true });
    const parsed = isErr(response.body) ? null : parsePickerAccounts(response.body as Record<string, unknown>);
    setAccountsFailed(parsed === null);
    setAccounts(parsed);
    setAccountsLoading(false);
  }, [client, workspaceId]);
  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  /** The shelf's own reports. Without the right to read them there are none, and that is no fault of the page. */
  const loadShelf = useCallback(async () => {
    const made = changesMade.current;
    const [list, of] = await Promise.all([client.call('reports_list', { workspaceId }), client.call('reports_sources', { workspaceId })]);
    if (changesMade.current !== made) return;
    const refused = (response: typeof list) => isErr(response.body) && (response.body.error === 'permission_denied' || response.status === 403);
    setShelfFailed((isErr(list.body) && !refused(list)) || (isErr(of.body) && !refused(of)));
    setOwnDenied(refused(list));
    // The shelf keeps the order the reports were made in: a new one stands last, right above «Neue Liste».
    setReports(isErr(list.body) ? [] : parseSavedReports((list.body as { reports?: unknown }).reports).reverse());
    setSources(isErr(of.body) ? [] : parseSources((of.body as { sources?: unknown }).sources));
  }, [client, workspaceId]);
  useEffect(() => {
    void loadShelf();
  }, [loadShelf]);

  // --- the state the address holds ----------------------------------------------------------------------

  const today = todayIso();
  const fyStart = fiscalYearStart ?? '01-01';
  const fallback = useMemo(() => defaultPeriod(fyStart, today), [fyStart, today]);

  // Opened without an address, by somebody who may read the own reports and not the books: her reports, not a padlock.
  const landing = useLandingTab('reports', ['statements', 'own'] as const, ADDRESS_KEYS.some((key) => params.has(key)) ? 'statements' : null);
  const lists = (reports ?? []).filter((report) => report.kind === 'list' && sources.some((source) => source.id === report.source && source.available));
  const source = useLandingTab('reports.own', lists.map((report) => report.source), null);
  const savedParam = params.get('saved') ?? (landing === 'own' && !tabbed ? (lists.find((report) => report.source === source)?.id ?? null) : null);
  const saved = reports?.find((report) => report.id === savedParam) ?? null;
  /** The own report on the page now, for an answer that comes after somebody moved on. */
  const here = useRef(savedParam);
  /** False once the page itself is gone: a late change is still stored, but the address is no longer this page's. */
  const alive = useRef(true);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  here.current = savedParam;
  const waiting = fiscalYearStart === null || book === null || (savedParam !== null && reports === null);
  const savedMissing = savedParam !== null && reports !== null && saved === null && !shelfFailed;
  const list = saved?.kind === 'list' ? saved : null;
  const listSource = list === null ? null : (sources.find((source) => source.id === list.source) ?? null);

  /** The table of the own reports is on show: a place of the tabs only, on the shelf they always stand beside the sheet. */
  const onOwn = tabbed && !ownDenied && savedParam === null && (params.get('report') === OWN || landing === 'own');

  // A link from before the shelf named every report but the Saldenbilanz: dates or a comparison without a name are its.
  const nameless: ReportTab | null = savedParam !== null || onOwn ? null : params.has('asOf') ? 'balance' : ['from', 'to', 'compare'].some((key) => params.has(key)) ? 'trial' : null;
  const tab: ReportTab = tabFrom(params.get('report')) ?? (saved?.kind === 'statement' ? (TAB_FOR_VERB[saved.source] ?? null) : null) ?? nameless ?? tabFrom(start) ?? 'balance';
  // A failed file belongs to the report it was asked for, also after the browser's Back.
  useEffect(() => setExportFailed(null), [savedParam, tab]);
  const compare: ComparePreset = comparePresetFrom(params.get('compare')) ?? saved?.statement?.compare ?? 'none';
  const account = params.get('account') ?? saved?.statement?.accountId ?? null;
  const entry = params.get('entry');
  // Two halves with a comparison each need more room than two halves with one figure.
  const wide = useMedia(tabbed && compare === 'none' ? WIDE_TABS : WIDE);

  /** A date in the address that is no real day falls back and says so, and never blanks the page. */
  const dateParam = (key: string): { value: string | null; invalid: boolean } => {
    const raw = params.get(key);
    if (raw === null || raw === '') return { value: null, invalid: false };
    return isIsoDate(raw) ? { value: raw, invalid: false } : { value: null, invalid: true };
  };
  const base: DateRange = saved?.open ?? fallback;
  const fromParam = dateParam('from');
  const toParam = dateParam('to');
  // `asOf` is how older links name the Bilanz's day.
  const asOfParam = tab === 'balance' ? dateParam('asOf') : { value: null, invalid: false };
  const to = asOfParam.value ?? toParam.value ?? base.to;
  const from = fromParam.value !== null && !(asOfParam.value !== null && fromParam.value > to) ? fromParam.value : base.from <= to ? (asOfParam.value === null ? base.from : fiscalYearStartFor(to, fyStart)) : fiscalYearStartFor(to, fyStart);
  const range = useMemo<DateRange>(() => ({ from, to }), [from, to]);
  const invalidDate = fromParam.invalid || toParam.invalid || asOfParam.invalid;
  const inverted = from > to;

  /** The period button that was pressed, for dates that are a month, a quarter and a year at once. */
  const [pressed, setPressed] = useState<(DateRange & { span: PeriodSpan; saved: string | null }) | null>(null);
  const savedSpan = saved?.statement?.period.mode === 'moving' && saved.open?.from === from && saved.open.to === to ? saved.statement.period.span : undefined;
  const meant: PeriodSpan | undefined = pressed !== null && pressed.saved === (saved?.id ?? null) && pressed.from === from && pressed.to === to ? pressed.span : savedSpan;

  const state: ViewState = { tab, from, to, compare, account, saved: saved?.id ?? null };

  /** The address of a view: only what differs from what the page would show without it. */
  const addressOf = useCallback(
    (next: ViewState, of: SavedReport | null = null) => {
      const query = new URLSearchParams();
      const start0 = of?.open ?? fallback;
      if (next.saved !== null) query.set('saved', next.saved);
      if (next.saved === null) query.set('report', next.tab);
      if (next.from !== start0.from || next.to !== start0.to) {
        query.set('from', next.from);
        query.set('to', next.to);
      }
      if (next.compare !== (of?.statement?.compare ?? 'none')) query.set('compare', next.compare);
      if (next.account !== null && next.account !== of?.statement?.accountId) query.set('account', next.account);
      return query;
    },
    [fallback],
  );
  const go = useCallback(
    (next: ViewState, of: SavedReport | null = null) => {
      setCard(null);
      setExportFailed(null);
      setParams(addressOf(next, of), { replace: false });
    },
    [addressOf, setParams],
  );
  /**
   * Period, comparison and account on the page are only a view, on an own report too: what the report keeps is set in
   * its own part of the period menu, so nobody changes a report for everybody by looking (D315).
   */
  const change = (part: Partial<ViewState>) => go({ ...state, ...part }, saved);
  const kept = saved?.kind === 'statement' ? saved.statement : null;
  /** The view shows something else than the report keeps. */
  const strayed = kept !== null && (from !== base.from || to !== base.to || (tab === 'ledger' ? account !== (kept.accountId ?? null) : compare !== kept.compare));
  const openTab = (next: ReportTab) => go({ ...state, tab: next, saved: null, account: account ?? null });
  const openOwn = () => {
    setCard(null);
    setExportFailed(null);
    // Passing through the own reports keeps period, comparison and account for the next tab, as every tab does.
    const query = new URLSearchParams({ report: OWN });
    if (from !== fallback.from || to !== fallback.to) {
      query.set('from', from);
      query.set('to', to);
    }
    if (compare !== 'none') query.set('compare', compare);
    if (account !== null) query.set('account', account);
    setParams(query, { replace: false });
  };
  const openReport = (report: SavedReport, open: typeof card = null) => {
    const query = new URLSearchParams({ saved: report.id });
    setCard(open);
    setFresh(null);
    setExportFailed(null);
    setParams(query, { replace: false });
  };
  const setEntry = (id: string | null) => {
    const query = new URLSearchParams(params);
    if (id === null) query.delete('entry');
    else query.set('entry', id);
    setParams(query, { replace: false });
  };

  /**
   * From a figure to its Kontoblatt, dates kept so both agree (S6). The Bilanz stands on ONE day: its window is the
   * fiscal year that day falls in, and the closing balance at that day is the figure that was pressed, unless the company
   * shows its account sheets after the closing entry (`reports.trial_closing_entry`): that entry is then in the list.
   */
  const ledgerView = (accountId: string): ViewState => ({ ...state, tab: 'ledger', account: accountId, saved: null, compare: 'none', from: tab === 'balance' ? fiscalYearStartFor(to, fyStart) : from });
  const openLedger = (accountId: string) => go(ledgerView(accountId));
  const openResult = () => go({ ...state, tab: 'income', saved: null, from: fiscalYearStartFor(to, fyStart) });

  // --- the statement ------------------------------------------------------------------------------------

  /** The exact input of the read, which the file and a saved report repeat (R32). */
  const request = useMemo(
    () => (tab === 'ledger' && account === null ? null : statementInput(VERB_FOR_TAB[tab], { from, to }, tab === 'ledger' ? 'none' : compare, account ?? undefined)),
    [tab, account, from, to, compare],
  );
  const isList = list !== null;
  const asked = JSON.stringify([tab, request, inverted, isList, onOwn]);
  const loading = reading || answered !== asked;
  const load = useCallback(async () => {
    if (waiting) return;
    // Only the newest question may answer: a slow reply for another period or report is dropped (critic, B1).
    const mine = (asking.current += 1);
    const answer = (next: Loaded | null, wrong: Trouble | null) => {
      if (asking.current !== mine) return;
      setLoaded(next);
      setTrouble(wrong);
      setAnswered(asked);
      setReading(false);
    };
    // Nothing is asked for a reversed period (R15), for a Kontoblatt without an account, or for a list, which reads itself.
    if (inverted || request === null || isList || onOwn) {
      answer(null, null);
      return;
    }
    setReading(true);
    setTrouble(null);
    const response = await client.call(VERB_FOR_TAB[tab], { workspaceId, ...request });
    if (isErr(response.body)) {
      const code = response.body.error;
      if (code === 'needs_chart') answer(null, { kind: 'needsChart' });
      else if (code === 'not_found' && tab === 'ledger') answer(null, { kind: 'accountMissing' });
      else answer(null, { kind: 'failed', error: response.body });
      return;
    }
    const parsed = parseStatement(tab, response.body as Record<string, unknown>);
    answer(parsed, parsed === null ? { kind: 'failed', error: UNREADABLE_REPLY } : null);
  }, [client, workspaceId, tab, request, inverted, waiting, isList, onOwn, asked]);
  useEffect(() => {
    void load();
  }, [load]);

  const names = useMemo(() => new Map((accounts ?? []).map((a) => [a.id, a] as const)), [accounts]);

  // --- saving ---------------------------------------------------------------------------------------------

  useEffect(() => {
    if (toast === null) return undefined;
    const timer = window.setTimeout(() => setToast(null), TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);

  /** One write of a saved report; the engine's answer, or null after its refusal went to `refuse`. */
  const write = async (verb: string, input: Record<string, unknown>, refuse: (words: string) => void): Promise<Record<string, unknown> | null> => {
    setBusy(true);
    const response = await client.call(verb, { workspaceId, idempotencyKey: once(verb), ...input });
    setBusy(false);
    if (isErr(response.body)) {
      const code = response.body.error;
      refuse(code === 'retention_locked' ? t('reports.error.retention') : code === 'permission_denied' ? t('reports.error.saveDenied') : code === 'report_changed' ? t('reports.error.changedMeanwhile') : t('reports.error.act'));
      return null;
    }
    return response.body as Record<string, unknown>;
  };
  const undoing = (verb: string, input: Record<string, unknown>, back: () => void) => async () => {
    setToast(null);
    const done = await write(verb, input, (words) => setToast({ words, undo: null }));
    if (done === null) return;
    await loadShelf();
    back();
  };

  const words = periodWords(namePeriod(range, fyStart, today, meant), range, fyStart, locale, t);
  const say = (failure: string) => setToast({ words: failure, undo: null });
  /** What a change of an own report left: said once, with the way back to the state before it. */
  const told = async (report: SavedReport, answer: Record<string, unknown>, sentence: 'changed' | 'restored' = 'changed') => {
    // With another change on its way the page is ahead of the engine: the last one reads the shelf.
    if (waitingChanges.current === 0) await loadShelf();
    const version = answer.version;
    if (answer.changed !== true || typeof version !== 'number') return;
    const name = String((answer.report as { name?: unknown } | undefined)?.name ?? report.name);
    setStamp((n) => n + 1);
    setToast({
      words: t(`reports.toast.${sentence}`, { name }),
      undo: undoing('reports_restore', { reportId: report.id, version: version - 1, ifVersion: version }, () => {
        setStamp((n) => n + 1);
        setBack((n) => n + 1);
        if (here.current === report.id) openReport(report, card);
      }),
    });
  };
  /** True when it is stored; a refused change is said, and the shelf read back. */
  const patch = async (report: SavedReport, part: Record<string, unknown>): Promise<boolean> => {
    const done = await enqueue(() => write('reports_update', { reportId: report.id, patch: part }, say));
    if (done !== null) await told(report, done);
    else if (waitingChanges.current === 0) await loadShelf();
    return done !== null;
  };

  /** The settings of what is on the page, never a figure. */
  const settingsOf = (view: ViewState, moving: boolean, span: PeriodSpan | undefined): NonNullable<SavedReport['statement']> => {
    const by = moving ? movingRuleFor({ from: view.from, to: view.to }, fyStart, today, span) : null;
    return {
      period: by !== null ? { mode: 'moving', ...by } : { mode: 'fixed', from: view.from, to: view.to },
      compare: view.tab === 'ledger' ? 'none' : view.compare,
      ...(view.tab === 'ledger' && view.account !== null ? { accountId: view.account } : {}),
    };
  };
  /** What the report keeps from now on. The page shows it at once; a refused change is read back from the engine and said. */
  const store = (report: SavedReport, part: Partial<NonNullable<SavedReport['statement']>>) => {
    if (report.statement === null) return;
    const statement = { ...report.statement, ...part };
    const next: SavedReport = { ...report, statement, open: resolvePeriod(statement.period, fyStart, today) };
    setReports((was) => was?.map((one) => (one.id === report.id ? next : one)) ?? null);
    setExportFailed(null);
    setPressed(null);
    if (alive.current && here.current === report.id) setParams(new URLSearchParams({ saved: report.id }), { replace: true });
    void patch(report, { statement: part });
  };

  /** One press: what is on the page is an own report, under a proposed name that is open to be typed over. */
  const addStatement = async () => {
    if (request === null) return;
    const statement = settingsOf(state, true, meant);
    const by = statement.period.mode === 'moving' ? statement.period : null;
    const own = t(TAB_LABEL[tab]);
    const proposed = `${own}, ${by === null ? words : t(`reports.save.rule.${by.which}.${by.span}`)}`;
    const name = freeName(proposed, (reports ?? []).map((report) => report.name));
    const back0 = { ...state, saved: null };
    const done = await write('reports_save', { name, source: VERB_FOR_TAB[tab], statement }, say);
    if (done !== null) await added(done, name, () => go(back0));
  };
  const added = async (done: Record<string, unknown>, name: string, before: () => void) => {
    const id = String((done.report as { id?: unknown } | undefined)?.id ?? done.reportId ?? '');
    await loadShelf();
    setFresh(id);
    setCard(phone || tabbed ? 'name' : null);
    setParams(new URLSearchParams({ saved: id }), { replace: false });
    setToast({ words: t('reports.toast.saved', { name }), undo: undoing('reports_delete', { reportId: id }, before) });
  };

  const newList = async (source: ListSource) => {
    const name = freeName(t('reports.list.newName', { source: named(source.titleI18n, source.id, locale) }), (reports ?? []).map((report) => report.name));
    const columns = source.columns.filter((column) => !column.custom).map((column) => column.key);
    const back0 = onOwn ? openOwn : saved !== null ? () => openReport(saved) : () => go({ ...state, saved: null });
    const done = await write('reports_save', { name, source: source.id, columns, format: 'csv' }, say);
    if (done !== null) await added(done, name, back0);
  };

  const duplicate = async (report: SavedReport) => {
    const done = await write('reports_duplicate', { reportId: report.id }, say);
    if (done === null) return;
    const id = String((done.report as { id?: unknown } | undefined)?.id ?? done.reportId ?? '');
    await loadShelf();
    setParams(new URLSearchParams({ saved: id }), { replace: false });
    setToast({ words: t('reports.toast.copied'), undo: undoing('reports_delete', { reportId: id }, () => openReport(report)) });
  };

  // The field shows what was typed; the shelf follows the engine, so a refused name stays in its field.
  const rename = (report: SavedReport, name: string) => {
    setFresh(null);
    return patch(report, { name });
  };
  const restore = async (report: SavedReport, version: number, newest: number) => {
    const done = await write('reports_restore', { reportId: report.id, version, ifVersion: newest }, say);
    if (done === null) return;
    setParams(new URLSearchParams({ saved: report.id }), { replace: true });
    await told(report, done, 'restored');
  };

  const remove = async (report: SavedReport) => {
    const done = await write('reports_delete', { reportId: report.id }, (failure) => setRemoving({ report, error: failure }));
    if (done === null) return;
    setRemoving(null);
    setCard(null);
    await loadShelf();
    setParams(new URLSearchParams(tabbed ? { report: OWN } : {}), { replace: false });
    setToast({ words: t('reports.toast.deleted', { name: report.name }), undo: null });
  };

  const toggleColumn = async (report: SavedReport, source: ListSource, key: string) => {
    const columns = toggledColumns(report.columns, key, source.columns.map((column) => column.key));
    // The tick answers at once; a refused write puts it back and says so.
    setReports((was) => was?.map((one) => (one.id === report.id ? { ...one, columns } : one)) ?? null);
    await patch(report, { columns });
  };

  // --- the file ---------------------------------------------------------------------------------------------

  /** The same input as the screen for a statement, a run of the saved list for a list. */
  const exportFile = async (format: 'pdf' | 'csv') => {
    setExportFailed(null);
    setBusy(true);
    const response =
      list !== null
        ? await client.call('reports_run', { workspaceId, reportId: list.id, format, idempotencyKey: once('run') })
        : await client.call('export_statement', { workspaceId, kind: tab, ...request, format });
    setBusy(false);
    if (isErr(response.body)) {
      setExportFailed(format);
      return;
    }
    let filename: string;
    if (list !== null) {
      const body = response.body as { contentBase64?: unknown; mime?: unknown };
      if (typeof body.contentBase64 !== 'string') {
        setExportFailed(format);
        return;
      }
      filename = `${list.name}.${format}`;
      const bytes = Uint8Array.from(atob(body.contentBase64), (c) => c.charCodeAt(0));
      download(filename, new Blob([bytes], { type: typeof body.mime === 'string' ? body.mime : 'application/octet-stream' }));
    } else {
      const artifact = parseArtifact(response.body as Record<string, unknown>);
      if (artifact === null) {
        setExportFailed(format);
        return;
      }
      filename = artifact.filename;
      download(filename, artifactBlob(artifact));
    }
    setToast({ words: t('reports.toast.file', { file: filename }), undo: null });
  };

  const settled = !loading && !waiting && loaded !== null && !isList && !onOwn;
  const currency = loaded?.view.baseCurrency ?? baseCurrency;
  const exportBlocked = isList
    ? !canRun
      ? t('reports.export.denied')
      : listSource?.available === false
        ? t('reports.error.sourceUnavailable')
        : null
    : request === null
      ? t('reports.export.needsAccount')
      : compare === 'archive' && tab !== 'ledger'
        ? t('reports.export.archiveCompare')
        : null;

  const menu: OverflowMenuItem[] = [
    { key: 'csv', label: t('reports.export.csv'), glyph: <DownloadGlyph size={16} />, disabled: exportBlocked !== null || busy, onSelect: () => void exportFile('csv') },
  ];
  // The tabs carry no button for it: on a sheet of tabs saving is one act among the others.
  if (tabbed && canSave && saved === null && !onOwn) {
    menu.push({ key: 'save', label: t('reports.save.title'), glyph: <SaveViewGlyph size={16} />, disabled: request === null || inverted || busy, onSelect: () => void addStatement() });
  }
  const history: OverflowMenuItem = { key: 'history', label: t('reports.action.history'), onSelect: () => setCard('history') };
  if (saved !== null && !canSave) menu.push(history);
  if (saved !== null && canSave) {
    const when = scheduleWords(saved.schedule, t);
    menu.push(
      { key: 'schedule', label: when === null ? t('reports.action.schedule') : `${t('reports.action.schedule')}: ${when}`, glyph: <ClockGlyph size={16} />, onSelect: () => setCard('schedule') },
      history,
      // Where the name is no field of its own on the page, this opens one.
      ...(phone || tabbed ? [{ key: 'rename', label: t('reports.action.rename'), onSelect: () => setCard('name') }] : []),
      { key: 'duplicate', label: t('reports.action.duplicate'), onSelect: () => void duplicate(saved) },
      { key: 'delete', label: t('reports.action.delete'), danger: true, onSelect: () => setRemoving({ report: saved, error: null }) },
    );
  }

  /** «Letztes Quartal, Vorjahr»: what the open report keeps, in one line. */
  const keptLine = (): string | undefined => {
    if (kept === null) return undefined;
    // Fixed dates are a year, a quarter or a month only when they are the whole of it, not up to today.
    const when = kept.period.mode === 'moving' ? ruleName(kept.period, t) : periodWords(namePeriod(kept.period, fyStart, '9999-12-31'), kept.period, fyStart, locale, t);
    const what = tab === 'ledger' ? (accounts ?? []).find((a) => a.id === kept.accountId)?.number : kept.compare === 'none' ? undefined : t(COMPARE_LABEL[kept.compare]);
    return what === undefined ? when : `${when}, ${what}`;
  };

  const exportButton = (
    <button
      type="button"
      className="btn btn--primary rp-export"
      aria-label={t('reports.export.pdf')}
      aria-disabled={exportBlocked !== null}
      disabled={busy && exportBlocked === null}
      onClick={() => {
        if (exportBlocked === null) void exportFile('pdf');
      }}
    >
      <DownloadGlyph size={16} />
      <span>{t('reports.export.pdf')}</span>
    </button>
  );

  const shelf = (after: () => void) => (
    <Shelf
      tab={savedParam !== null && saved === null && !savedMissing ? null : tab}
      savedId={saved?.id ?? null}
      reports={reports ?? []}
      sources={canSave ? sources : []}
      failed={shelfFailed}
      onTab={(next) => {
        after();
        openTab(next);
      }}
      onReport={(report) => {
        after();
        openReport(report);
      }}
      onNewList={(source) => {
        after();
        void newList(source);
      }}
      onRetry={() => void loadShelf()}
    />
  );

  const title = saved?.name ?? t(TAB_LABEL[tab]);
  const named0 = namePeriod(range, fyStart, today, meant);
  const running = to === today && named0.kind !== 'custom' && named0.kind !== 'month';
  const accountOf = account === null ? null : (names.get(account) ?? (loaded?.tab === 'ledger' && loaded.view.account.id === account ? { ...loaded.view.account, archived: false } : null));
  const pickAccount = (close: () => void) => (
    <AccountPicker
      accounts={accounts}
      loading={accountsLoading}
      failed={accountsFailed}
      selectedId={account}
      onPick={(id) => {
        close();
        change({ account: id });
      }}
      onRetry={() => void loadAccounts()}
    />
  );

  const verdict = settled ? <p>{loaded.view.reconciles ? t(reconciledKey(loaded.tab)) : t('reports.mismatch.title')}</p> : null;
  /** D331: a report of a closed year says that it reads as before the closing entry. */
  const leftOut = (date: string | undefined): string[] => (date === undefined ? [] : [t('reports.generalLedger.closeLeftOut', { date: formatDate(date) })]);
  /** The fixed sentence of a statement is a question of the agent; whether it reconciles and what was left out stay at the spot. */
  /** A report that does not agree with the journal is a warning: its mark stays. Everything else about it is asked in the agent. */
  const disagrees = settled && !loaded.view.reconciles;
  const also = (closingEntryDate: string | undefined) => (
    <>
      {settled && loaded.view.reconciles && <PageExplain of={loaded.tab === 'balance' ? 'balanceTies' : loaded.tab === 'ledger' ? 'ledgerTies' : 'reportTies'} quiet />}
      {closingEntryDate !== undefined && <PageExplain of="closeLeftOut" quiet values={{ date: formatDate(closingEntryDate) }} />}
    </>
  );
  const info = (heading: string, of: PageExplainKey, closingEntryDate?: string) => (
    <>
    <PageExplain
      of={of}
      keeps={disagrees}
      draw={(say) => (
        <IconButton
          icon="info"
          small
          className="rp-info"
          name={heading}
          context={
            <>
              {[...say.said, ...leftOut(closingEntryDate)].map((part) => (
                <p key={part}>{part}</p>
              ))}
              {verdict}
            </>
          }
        />
      )}
    />
    {also(closingEntryDate)}
    </>
  );
  const flagged = new Set((settled ? (loaded.view.mismatchedAccounts ?? []) : []).map((m) => m.account.id));
  const language = locale === 'de-CH' ? 'de' : 'en';

  const controls = onOwn ? (
    canSave && sources.length > 0 && <NewListMenu sources={sources} onNewList={(source) => void newList(source)} triggerClassName="btn btn--secondary btn--sm rp-pick" />
  ) : isList ? (
    listSource !== null && (
      <CardButton name={t('reports.list.columns')} label={t('reports.list.columns')} glyph={<ListGlyph size={16} />} align="end" className="rp-menu-pop">
        {() => (
          <fieldset className="rp-checks" disabled={!canSave}>
            <legend className="rp-sr">{t('reports.list.columns')}</legend>
            {listSource.columns.map((column) => (
              <label key={column.key}>
                <input type="checkbox" checked={isList && list.columns.includes(column.key)} onChange={() => isList && void toggleColumn(list, listSource, column.key)} />
                <span>{named(column.labelI18n, column.key, locale)}</span>
              </label>
            ))}
          </fieldset>
        )}
      </CardButton>
    )
  ) : (
    <>
      {tab === 'ledger' && (
        <CardButton
          name={`${t('reports.account')}: ${accountOf === null ? t('reports.picker.pick') : `${accountOf.number} ${accountOf.name}`}`}
          label={accountOf === null ? t('reports.picker.pick') : phone ? accountOf.number : `${accountOf.number} ${accountOf.name}`}
          className="rp-account-pop"
        >
          {pickAccount}
        </CardButton>
      )}
      {/* The menu belongs to its report: another one, also by the browser's Back, starts with its own. */}
      <PeriodMenu key={saved?.id ?? 'fixed'} range={range} fiscalYearStart={fyStart} today={today} locked={locked} phone={phone} meant={meant} onPick={(next, span) => {
        setPressed(span === undefined ? null : { ...next, span, saved: saved?.id ?? null });
        change(next);
      }}
        keptLine={keptLine()}
        keptWords={kept === null ? undefined : ruleWords(kept.period, t)}
        kept={saved !== null && kept !== null && canSave ? (
          <KeptPart
            kept={kept}
            open={base}
            fiscalYearStart={fyStart}
            today={today}
            accounts={tab === 'ledger' ? (accounts ?? []).filter((a) => !a.archived || a.id === kept.accountId).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` })) : null}
            onStore={(next) => store(saved, next)}
          />
        ) : undefined}
      />
      {tab !== 'ledger' && (
        <OverflowMenu
          label={`${t('reports.compare.label')}: ${t(COMPARE_LABEL[compare])}`}
          triggerClassName="btn btn--secondary btn--sm rp-pick"
          triggerLabel={
            <>
              {!phone && <CompareGlyph size={16} />}
              <span className="rp-pick-words">{phone && compare === 'none' ? t('reports.compare.label') : t(COMPARE_LABEL[compare])}</span>
              <ChevronDownGlyph size={16} />
            </>
          }
          items={COMPARE_PRESETS.map((value) => ({ key: value, label: t(COMPARE_LABEL[value]), checked: value === compare, onSelect: () => change({ compare: value }) }))}
        />
      )}
      {strayed && saved !== null && kept !== null && (
        <IconButton icon="restore" small name={t('reports.kept.back')} context={ruleWords(kept.period, t)} onClick={() => openReport(saved)} />
      )}
      {canSave && !tabbed && saved === null && !savedMissing && (
        <button type="button" className="btn btn--secondary btn--sm rp-pick rp-add" aria-label={t('reports.save.title')} disabled={request === null || inverted || busy} onClick={() => void addStatement()}>
          <SaveViewGlyph size={16} />
          {!phone && <span className="rp-pick-words">{t('reports.save.title')}</span>}
        </button>
      )}
    </>
  );

  const content = () => {
    if (onOwn) return <OwnReports reports={reports} sources={sources} phone={phone} failed={shelfFailed} onOpen={openReport} onRetry={() => void loadShelf()} />;
    if (isList) {
      if (listSource === null || !listSource.available) {
        return waiting || (sources.length === 0 && !shelfFailed && reports === null) ? null : (
          <div className="rp-card rp-note">
            <span>{t('reports.error.sourceUnavailable')}</span>
          </div>
        );
      }
      return <ListReport key={list.id} report={list} source={listSource} currency={baseCurrency ?? 'CHF'} phone={phone} />;
    }
    if (trouble?.kind === 'needsChart') {
      return (
        <div className="state-panel panel">
          <h3 className="state-title">{t(TAB_LABEL[tab])}</h3>
          <p className="state-body">{t('reports.error.needsChart')}</p>
          <Link className="btn btn--secondary" to="/accounts">
            {t('reports.error.needsChartAction')}
          </Link>
        </div>
      );
    }
    if (trouble?.kind === 'failed') return <ErrorBanner error={trouble.error} message={t('reports.error.transport')} onRetry={() => void load()} context="read" />;
    if (loading || waiting) {
      return (
        <div className="rp-card rp-pending">
          <Skeleton rows={tab === 'balance' || tab === 'income' ? 10 : 8} labelKey="reports.loading" />
        </div>
      );
    }
    if (inverted) return null;
    if (loaded === null) {
      return (
        <div className="rp-card rp-pick-account">
          <p className={trouble?.kind === 'accountMissing' ? 'rp-field-error' : 'rp-pick-account-words'}>
            {t(trouble?.kind === 'accountMissing' ? 'reports.error.accountNotFound' : 'reports.empty.noAccountPicked')}
          </p>
          {pickAccount(() => undefined)}
        </div>
      );
    }
    const quiet = loaded.tab === 'ledger' ? false : loaded.view.noActivity || (loaded.tab === 'trial' && loaded.view.rows.length === 0);
    return (
      <div className="rp-card">
        {quiet && (
          <div className="rp-note" role="status">
            <span>{t('reports.empty.period')}</span>
            <Link className="rp-link" to={newEntryHref}>
              {t('reports.empty.structureAction')}
            </Link>
          </div>
        )}
        {loaded.tab === 'trial' ? (
          (loaded.view.rows.length > 0 || loaded.view.priorYears !== undefined) && (
            <TrialBalance
              view={loaded.view}
              locale={language}
              phone={phone}
              hideZero={hideZero}
              info={info(t('reports.trialBalance.totalsTitle'), 'trialTotals', loaded.view.closingEntryDate)}
              flagged={flagged}
              ledgerHref={(accountId) => `?${addressOf(ledgerView(accountId)).toString()}`}
            />
          )
        ) : loaded.tab === 'balance' ? (
          <BalanceSheet
            view={loaded.view}
            locale={language}
            phone={phone}
            wide={wide}
            roomy={tabbed}
            closingTotal={closingTotal}
            hideZero={hideZero}
            yearStart={fiscalYearStartFor(loaded.view.asOf, fyStart)}
            info={info('OR Art. 959a', 'balanceOrder', loaded.view.closingEntryDate)}
            names={names}
            flagged={flagged}
            onLedger={openLedger}
            onIncome={openResult}
            onOpenEntry={setEntry}
          />
        ) : loaded.tab === 'income' ? (
          <IncomeStatement
            view={loaded.view}
            locale={language}
            phone={phone}
            closingTotal={closingTotal}
            hideZero={hideZero}
            periodHead={running && !phone ? t('reports.period.until', { period: words, date: shortDay(to, to.slice(0, 4)) }) : phone ? periodWords(named0, range, fyStart, locale, t, true) : words}
            compareWord={t(compare === 'period' ? 'reports.compare.priorPeriod' : 'reports.compare.priorYear')}
            wholeYear={named0.kind === 'year' || (named0.kind === 'custom' && from === fiscalYearStartFor(to, fyStart))}
            info={info('OR Art. 959b', 'incomeOrder')}
            names={names}
            flagged={flagged}
            onLedger={openLedger}
            onOpenEntry={setEntry}
          />
        ) : (
          <GeneralLedger key={loaded.view.account.id} view={loaded.view} phone={phone} names={names} onOpenEntry={setEntry} />
        )}
      </div>
    );
  };

  const places = [...SHELF_TABS.map((value) => ({ id: value as string, label: t(TAB_LABEL[value]) })), ...(ownDenied ? [] : [{ id: OWN, label: t('reports.tab.own') }])];
  /** Which tab the page stands on: an own report belongs to «Meine Berichte», whatever statement it shows. */
  const place: ReportTab | typeof OWN = onOwn || (savedParam !== null && (saved !== null || reports === null)) ? OWN : tab;
  const openPlace = (id: string) => {
    const next = tabFrom(id);
    if (next === null) openOwn();
    else openTab(next);
  };

  const infos = (
    <>
      {!isList && loaded?.tab === 'ledger' && settled && (
        <>
        <PageExplain
          of={loaded.view.naturalSide === 'debit' ? 'ledgerDebit' : 'ledgerCredit'}
          keeps={disagrees}
          draw={() => (
        <IconButton
          icon="info"
          small
          className="rp-info"
          name={t('reports.generalLedger.naturalSideTitle')}
          context={
            <>
              <p>{`${t(`reports.generalLedger.naturalSide.${loaded.view.naturalSide}`)} ${t('reports.generalLedger.signFromStatement')}`}</p>
              {hasCloseEntry(loaded.view.lines) && <p>{t('reports.generalLedger.closedYearNote')}</p>}
              {loaded.view.closingEntryDate !== undefined && <p>{t('reports.generalLedger.closeLeftOut', { date: formatDate(loaded.view.closingEntryDate) })}</p>}
              {loaded.view.priorYearsMinor !== undefined && <p>{t('reports.generalLedger.priorYears', { amount: formatMoney(loaded.view.priorYearsMinor, loaded.view.baseCurrency) })}</p>}
              {verdict}
            </>
          }
        />
          )}
        />
        {hasCloseEntry(loaded.view.lines) && <PageExplain of="ledgerClosedYear" quiet />}
        {loaded.view.priorYearsMinor !== undefined && <PageExplain of="ledgerPriorYears" quiet values={{ amount: formatMoney(loaded.view.priorYearsMinor, loaded.view.baseCurrency) }} />}
        {also(loaded.view.closingEntryDate)}
        </>
      )}
    </>
  );
  /** Everything under the head: what is wrong, the open card, the report. The same in both layouts. */
  const sheet = (
    <>
      {tabbed && !onOwn && shelfFailed && (
        <div className="rp-card rp-note" role="alert">
          <span>{t('reports.error.shelf')}</span>
          <button type="button" className="rp-link" onClick={() => void loadShelf()}>
            {t('reports.error.transportRetry')}
          </button>
        </div>
      )}
      {savedMissing && <p className="rp-field-error">{t('reports.error.savedMissing')}</p>}
      {invalidDate && <p className="rp-field-error">{t('reports.error.invalidDate')}</p>}
      {inverted && !isList && <p className="rp-field-error">{t('reports.error.invalidPeriod')}</p>}

      {card === 'name' && saved !== null && canSave && (
        <InPlace label={t('reports.name.label')} onClose={() => setCard(null)}>
          <NameField key={`name-${saved.id}`} name={saved.name} fresh className="field" onStore={(name) => rename(saved, name)} onLeft={() => setCard((was) => (was === 'name' ? null : was))} />
        </InPlace>
      )}
      {card === 'schedule' && saved !== null && <ScheduleCard key={`schedule-${saved.id}-${String(back)}`} report={saved} enqueue={enqueue} onChanged={(answer) => void told(saved, answer)} onClose={() => setCard(null)} />}
      {card === 'history' && saved !== null && (
        <HistoryCard key={`history-${saved.id}`} canRestore={canSave} reportId={saved.id} stamp={String(stamp)} busy={busy} onRestore={(version, newest) => void restore(saved, version, newest)} onClose={() => setCard(null)} />
      )}

      {content()}
    </>
  );

  return (
    <NegativeFiguresContext.Provider value={negativeFigures}>
    <section className="rp" aria-labelledby="rp-title">
      <SurfaceHeader
        title={tabbed && saved !== null ? saved.name : t('reports.title')}
        titleId="rp-title"
        {...(tabbed && savedParam !== null ? { back: { path: `/reports?report=${OWN}`, label: t('reports.tab.own') } } : {})}
        help={
          <>
            {currency !== null && !isList && !onOwn && (
              <Tooltip content={t('reports.currencyNote', { currency })}>
                <span className="rp-currency" tabIndex={0}>
                  {currency}
                </span>
              </Tooltip>
            )}
            <SurfaceHelp surface="Reports" />
          </>
        }
        titleAside={
            settled &&
            !loaded.view.reconciles && (
              <Mismatch
                reconciliation={loaded.view.reconciliation}
                accounts={loaded.view.mismatchedAccounts ?? []}
                currency={loaded.view.baseCurrency}
                range={range}
                onLedger={loaded.tab === 'ledger' ? null : openLedger}
              />
            )
        }
        actions={
          <>
            {!onOwn && <Tooltip content={exportBlocked ?? (isList ? t('reports.export.listPdf') : t('reports.export.notArchival'))}>{exportButton}</Tooltip>}
            {!onOwn && <OverflowMenu label={t('reports.headerActions')} items={menu} />}
            <PageViewMenu
              keys={[]}
              resetAlso={['reports.page_layout', 'reports.start', 'reports.zero_lines']}
              allHref="/my-settings?area=reports"
              head={
                <>
                  <CompanyChoice prefKey="reports.page_layout" value={layout} onChange={(next) => void setOwnLayout(next)} />
                  <CompanyChoice prefKey="reports.start" value={start} onChange={(next) => void setOwnStart(next)} />
                  <CompanyChoice prefKey="reports.zero_lines" value={zeroLines} onChange={(next) => void setOwnZero(next)} />
                </>
              }
            />
          </>
        }
      />

      {exportFailed !== null && (
        <p className="rp-export-error" role="alert">
          <span>{t('reports.error.export')}</span>
          <button type="button" className="rp-link" onClick={() => void exportFile(exportFailed)}>
            {t('reports.error.exportRetry')}
          </button>
        </p>
      )}

      {tabbed ? (
        phone ? (
          <div className="rp-main">
            <div className="rp-head rp-head--tabs">
              <OverflowMenu
                label={`${t('reports.shelf.label')}: ${t(place === OWN ? 'reports.tab.own' : TAB_LABEL[place])}`}
                triggerClassName="btn btn--secondary btn--sm rp-pick"
                triggerLabel={
                  <>
                    <span className="rp-pick-words">{t(place === OWN ? 'reports.tab.own' : TAB_LABEL[place])}</span>
                    <ChevronDownGlyph size={16} />
                  </>
                }
                items={places.map((item) => ({ key: item.id, label: item.label, checked: item.id === place, onSelect: () => openPlace(item.id) }))}
              />
              {infos}
              <div className="rp-controls">{controls}</div>
            </div>
            {sheet}
          </div>
        ) : (
          <div className="rp-tabbed">
            <Tabs tabs={places} activeId={place} onChange={openPlace} label={t('reports.shelf.label')}>
              <div className="rp-head">
                {infos}
                <div className="rp-controls">{controls}</div>
              </div>
              <div className="rp-main">{sheet}</div>
            </Tabs>
          </div>
        )
      ) : (
        <div className="rp-lib">
          {!phone && <div className="rp-card rp-shelf-card">{shelf(() => undefined)}</div>}
          <div className="rp-main">
            <div className="rp-head">
              {phone ? (
                <CardButton name={`${t('reports.shelf.label')}: ${title}`} label={title} glyph={isList ? <ListGlyph size={16} /> : <FileGlyph size={16} />} className="rp-shelf-pop">
                  {(close) => shelf(close)}
                </CardButton>
              ) : (
                <h2 className="rp-title">
                  {saved !== null && canSave ? <NameField key={saved.id} name={saved.name} fresh={fresh === saved.id} className="rp-name" onStore={(name) => rename(saved, name)} /> : title}
                </h2>
              )}
              {infos}
              <div className="rp-controls">{controls}</div>
            </div>
            {sheet}
          </div>
        </div>
      )}

      {removing !== null && (
        <Modal
          open
          role={'alertdialog'}
          onClose={() => setRemoving(null)}
          title={t('reports.remove.title', { name: removing.report.name })}
          closeLabel={t('reports.remove.keep')}
          describedById="rp-remove-body"
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setRemoving(null)}>
                {t('reports.remove.keep')}
              </button>
              <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void remove(removing.report)}>
                {t('reports.remove.act')}
              </button>
            </>
          }
        >
          <p id="rp-remove-body">{t('reports.remove.body')}</p>
          {removing.error !== null && (
            <p className="rp-field-error" role="alert">
              {removing.error}
            </p>
          )}
        </Modal>
      )}

      {toast !== null && (
        <div className="rp-toast" role="status">
          <span>{toast.words}</span>
          {toast.undo !== null && (
            <button type="button" onClick={() => void toast.undo?.()}>
              {t('reports.toast.undo')}
            </button>
          )}
        </div>
      )}

      {entry !== null && (
        <EntryDrawer
          key={entry}
          mode="view"
          entryId={entry}
          canPost={canPost}
          onClose={() => setEntry(null)}
          onWritten={() => {
            // A reversal from the drawer moves the figures on the page.
            void load();
          }}
        />
      )}
    </section>
    </NegativeFiguresContext.Provider>
  );
}

/** A choice of the gear that follows the company until the person makes it: what holds is what is chosen, whoever chose it. */
function CompanyChoice({ prefKey, value, onChange }: { prefKey: string; value: string; onChange: (next: string) => void }) {
  const { locale } = useI18n();
  const def = prefDef(prefKey);
  if (def === undefined || def.schema.type !== 'enum') return null;
  const words = (text: { en: string; 'de-CH': string } | undefined) => (text === undefined ? '' : locale === 'en' ? text.en : text['de-CH']);
  return (
    <div className="page-view__choice" data-pref={prefKey}>
      <span className="page-view__label" aria-hidden="true">
        {words(def.label)}
      </span>
      <Segmented label={words(def.label)} value={value} options={def.schema.values.filter((v) => v !== 'workspace').map((v) => ({ value: v, label: words(def.valueLabels?.[v]) }))} onChange={onChange} />
    </div>
  );
}
