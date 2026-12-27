/**
 * «Abschluss» (G22 §11, the owner's pick of 22.12.2026: months left, steps right). One page for closing a month and a
 * year: the periods on the left, the steps of the chosen one on the right, each opening below itself with its open
 * records and its acts. It took over the pages Perioden, Checklisten and Fremdwährung; their addresses lead here.
 *
 * What a step says comes from the engine (`closing_get`): settled by the books, or by a person or an agent, and the
 * page shows which. The page asks for writes only through the verbs those pages used (`close_month`, `reopen_month`,
 * `unlock_period`, `close_year`, the checklist verbs, the posting verbs); a lock is the engine's word, never this
 * file's. A year is closed directly only while no guided year-end is open, read again at the click, and an answer
 * that cannot be read sends nothing (D152).
 *
 * `/abschluss?period=2026-11&step=fx` opens a period and a step; `?view=log` is the audit trail and
 * `?view=checklists` the other checklists (MWST, Lohn, abandoned runs).
 */
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useWorkspaceId } from '../../app/workspace';
import { ChevronDownGlyph, DoneCheckGlyph } from '../../components/icons';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Workspace } from '../../components/workspace/DockedPanel';
import { formatDate, formatMoney, useT } from '../../i18n';
import { useConsequence } from '../../lib/approval-tiers';
import { bookDayOf } from '../../lib/bookDay';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useLockWords } from '../../lib/useLockWords';
import { MissingRatesNote, missingRatesAnswer } from '../Checklists/MissingRates';
import { PayoutSalesNote, payoutSalesAnswer } from '../Checklists/PayoutSales';
import { useClient } from '../../lib/client-context';
import { useCalendarFormat } from '../../lib/format';
import { entryHref } from '../../lib/addresses';
import { Checklists } from '../Checklists/Checklists';
import { ReasonDialog } from '../Checklists/Dialogs';
import type { ActCall } from '../Checklists/RunDetail';
import { knownKey, openStepsOf, refusalDetailOf, MONTH_CLOSE_TEMPLATE_ID, parseRun, parseRunList, parseYearDrafts, YEAR_CLOSE_TEMPLATE_ID, type YearDraftView } from '../Checklists/model';
import { YearDrafts } from '../Checklists/YearDrafts';
import { AuditPanel } from '../Periods/AuditPanel';
import { TableGear } from '../../components/TableList';
import { Assign, plannedName, useMembers } from './Assign';
import type { ClosingActs, ItemWrite, StepProps, StepRefusal } from './acts';
import { FxStep } from './FxStep';
import { ClosingGear } from './Gear';
import { lastDayBefore, MONTH_RE, openingMonth, parseOverview, parsePeriodView, YEAR_RE, type OverviewView, type PeriodView, type StepView } from './model';
import { ActButton, type Off } from './parts';
import { PeriodList } from './PeriodList';
import { ReceiptsStep } from './ReceiptsStep';
import { actorName, StepTable } from './StepTable';
import { AccrualsStep, BankStep, EntriesStep, OpenItemsStep, Reopen, ReviewStep, VatStep } from './Steps';
import { YearStep } from './YearStep';
import { useFolded } from './usePhone';
import { bookedState, useWriteKeys } from './writeKeys';
import './Closing.css';

/** A hard lock with one of these reasons is the law's, not the operator's: nothing offers to open it. */
const SEALED_REASONS = new Set(['vat_filed', 'year_close']);
const DENIED = new Set(['permission_denied', 'forbidden']);

type Load<T> = { status: 'loading' } | { status: 'error'; error: Err } | { status: 'ok'; value: T };
type Strip = 'close' | 'direct' | null;

const BROKEN: Err = { ok: false, error: 'unexpected_error' } as Err;

export function Closing() {
  const workspaceId = useWorkspaceId();
  const [params] = useSearchParams();
  if (workspaceId === null) return <NoWorkspaceState />;
  if (params.get('view') === 'log') return <Log />;
  if (params.get('view') === 'checklists' || params.get('run') !== null) return <Checklists key={workspaceId} />;
  // Keyed per workspace: an answer that lands after a switch belongs to an instance that is gone.
  return <ClosingPage key={workspaceId} workspaceId={workspaceId} />;
}

/** «Protokoll»: the audit trail with its chain state. */
function Log() {
  const t = useT();
  return (
    <section className="closing" aria-labelledby="closing-title">
      <SurfaceHeader title={t('audit.title')} titleId="closing-title" back={{ path: '/abschluss', label: t('closing.title') }} actions={<TableGear />} />
      <AuditPanel />
    </section>
  );
}

function ClosingPage({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const cal = useCalendarFormat();
  const client = useClient();
  const words = useLockWords();
  const navigate = useNavigate();
  const [params, setParams] = usePageParams();
  const narrow = useFolded();
  const canPeriods = useCan(CAP.managePeriods);
  const canUnlock = useCan(CAP.unlockPeriod);
  const canManage = useCan(CAP.manageChecklists);
  const closeMonthSentence = useConsequence('close_month');
  const closeYearSentence = useConsequence('close_year');

  const asked = params.get('period');
  const named = asked !== null && (MONTH_RE.test(asked) || YEAR_RE.test(asked)) ? asked : null;
  const step = params.get('step');

  const [overview, setOverview] = useState<Load<OverviewView>>({ status: 'loading' });
  const [detail, setDetail] = useState<Load<PeriodView>>({ status: 'loading' });
  const [picking, setPicking] = useState(false);
  const [strip, setStrip] = useState<Strip>(null);
  const [rateReason, setRateReason] = useState('');
  const [abandoning, setAbandoning] = useState(false);
  /** Beside the page: where a step docks its panel. */
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const [working, setWorking] = useState(false);
  const [refusal, setRefusal] = useState<StepRefusal | null>(null);
  const [said, setSaid] = useState<ReactNode>(null);
  const [failed, setFailed] = useState<ReactNode>(null);
  /** The way back of the last stored change, and how often one was taken: an open step reads its records again. */
  const [undo, setUndo] = useState<(() => Promise<void>) | null>(null);
  const [undone, setUndone] = useState(0);
  const [sealed, setSealed] = useState<Record<string, { minor: number; currency: string }>>({});

  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const overviewToken = useRef(0);
  const detailToken = useRef(0);
  const listYear = useRef<string | null>(named !== null && YEAR_RE.test(named) ? named : null);

  const loadOverview = useCallback(async () => {
    const mine = ++overviewToken.current;
    const { body } = await client.call('closing_overview', { workspaceId, ...(listYear.current === null ? {} : { year: listYear.current }) });
    if (!live.current || mine !== overviewToken.current) return;
    if (isErr(body)) return setOverview({ status: 'error', error: body });
    const parsed = parseOverview(body);
    setOverview(parsed === null ? { status: 'error', error: BROKEN } : { status: 'ok', value: parsed });
  }, [client, workspaceId]);
  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const members = useMembers(workspaceId);
  const months = overview.status === 'ok' ? overview.value : null;
  // The first answer picks the period when the address names none; browsing another year never moves the choice.
  const [first, setFirst] = useState<string | null>(null);
  useEffect(() => {
    if (first === null && months !== null) setFirst(openingMonth(months.months) ?? months.year);
  }, [first, months]);
  const period = named ?? first;

  // The period on screen NOW. A write is bound to the period it was sent for: when it answers after the person moved on,
  // it may refresh the list, but it never brings its own month back under the new address.
  const shown = useRef(period);
  shown.current = period;

  const loadDetail = useCallback(async () => {
    if (period === null || period !== shown.current) return;
    const mine = ++detailToken.current;
    const { body } = await client.call('closing_get', { workspaceId, period });
    if (!live.current || mine !== detailToken.current) return;
    if (isErr(body)) return setDetail({ status: 'error', error: body });
    const parsed = parsePeriodView(body);
    setDetail(parsed === null ? { status: 'error', error: BROKEN } : { status: 'ok', value: parsed });
  }, [client, workspaceId, period]);
  useEffect(() => {
    setDetail({ status: 'loading' });
    setStrip(null);
    setRefusal(null);
    setSaid(null);
    setUndo(null);
    setFailed(null);
    void loadDetail();
  }, [loadDetail]);

  // A period from the address brings its own year into the list, once.
  const view = detail.status === 'ok' ? detail.value : null;
  const placed = useRef<string | null>(null);
  useEffect(() => {
    if (view === null || placed.current === view.period) return;
    placed.current = view.period;
    if (months !== null && months.year === view.fiscalYear) return;
    listYear.current = view.fiscalYear;
    void loadOverview();
  }, [view, months, loadOverview]);

  const reload = useCallback(async () => {
    await Promise.all([loadDetail(), loadOverview()]);
  }, [loadDetail, loadOverview]);

  // What the held keys belong to: the lock, the drafts and the postings as they were last read. While a read is under way the last one stands.
  const seenState = useRef('');
  if (view !== null) seenState.current = `${view.period}:${view.lock?.kind ?? ''}:${view.lock?.lockedAt ?? ''}:${bookedState(view.checklist.items)}`;

  const go = (next: { period?: string; step?: string | null }) => {
    const p = new URLSearchParams();
    const target = next.period ?? period;
    if (target !== null) p.set('period', target);
    const nextStep = next.step !== undefined ? next.step : null;
    if (nextStep !== null) p.set('step', nextStep);
    setParams(p, { replace: next.period === undefined });
  };

  const explain = (e: Err): string => {
    const where = typeof e.period === 'string' ? cal.calendar(e.period) : '';
    if (e.error === 'period_locked') return t('period.err.locked', { period: where });
    if (e.error === 'hard_lock_sealed') return t('period.err.sealed', { period: where });
    if (e.error === 'year_already_closed') return t('period.err.yearClosed');
    if (e.error === 'year_close_in_progress') return t('period.yearCloseRunNote', { year: view?.period ?? '' });
    if (e.error === 'year_close_unverified') return t('period.err.yearUnverified');
    if (e.error === 'own_steps_open') return t('checklists.sealRefusal.own_steps_open', { steps: openStepsOf(e) });
    if (knownKey(`checklists.sealRefusal.${e.error}`)) return t(`checklists.sealRefusal.${e.error}`, { year: refusalDetailOf(e) ?? '' });
    return t('period.err.generic');
  };

  /** What still waits in the year stands under the sentence, each kind leading to its list. */
  const refused = (e: Err, kinds: readonly YearDraftView[]): ReactNode => (
    <>
      {explain(e)}
      {kinds.length > 0 && (
        <div className="clo-acts">
          <YearDrafts kinds={kinds} />
        </div>
      )}
    </>
  );

  const keys = useWriteKeys(seenState.current);

  /** One lock or seal write, its words in the card's head. They name the period, so they are said wherever the person is. */
  const lockWrite = async (verb: string, input: Record<string, unknown>, words: (body: Record<string, unknown>) => ReactNode) => {
    setWorking(true);
    setFailed(null);
    setSaid(null);
    setUndo(null);
    const { body } = await client.call(verb, { workspaceId, ...input, idempotencyKey: keys.keyFor([verb, input]) });
    keys.settle([verb, input], body);
    if (!live.current) return;
    setWorking(false);
    setStrip(null);
    if (isErr(body)) setFailed(refused(body, parseYearDrafts(body.kinds)));
    else setSaid(words(body as Record<string, unknown>));
    await reload();
  };

  /**
   * The run an answer is written on. A month or a year nobody started has none yet, so the first answer starts it: the
   * same `checklist_start` an agent calls. A run that was abandoned stays abandoned, and the answer opens a fresh one.
   */
  const ensureRun = async (v: PeriodView): Promise<string | Err> => {
    if (v.run !== null && v.run.status !== 'abandoned') return v.run.runId;
    const input = { templateId: v.kind === 'month' ? MONTH_CLOSE_TEMPLATE_ID : YEAR_CLOSE_TEMPLATE_ID, period: v.period, restart: true };
    const { body } = await client.call('checklist_start', { workspaceId, ...input, idempotencyKey: keys.keyFor(['checklist_start', input]) });
    keys.settle(['checklist_start', input], body, 'part');
    if (isErr(body)) return body;
    return parseRun(body)?.runId ?? BROKEN;
  };

  /** One write on the period's checklist, and the books read again. Answers the refusal, null when there is none. */
  const write = async ({ verb, itemId, input }: ItemWrite): Promise<Err | null> => {
    if (view === null) return null;
    setWorking(true);
    setRefusal(null);
    setSaid(null);
    setUndo(null);
    const run = await ensureRun(view);
    let answer: Awaited<ReturnType<typeof client.call>>['body'];
    if (typeof run !== 'string') answer = run;
    else {
      const what = [verb, run, itemId, input];
      answer = (await client.call(verb, { workspaceId, runId: run, itemId, ...input, idempotencyKey: keys.keyFor(what) })).body;
      keys.settle(what, answer);
    }
    if (!live.current) return null;
    if (view.period !== shown.current) {
      setWorking(false);
      return null;
    }
    if (isErr(answer)) {
      setWorking(false);
      return answer;
    }
    // Free again once the answer is read, so a choice just made never shows the one before it.
    await reload();
    if (live.current) setWorking(false);
    return null;
  };

  const item = async (verb: ItemWrite['verb'], itemId: string, input: Record<string, unknown>) => {
    const refused = await write({ verb, itemId, input });
    if (refused === null) return;
    const extra = typeof refused.exportedAt === 'string' ? refused.exportedAt : typeof refused.attestedOn === 'string' ? refused.attestedOn : null;
    setRefusal({ itemId, code: refused.error, detail: extra });
  };

  const acts: ClosingActs = {
    working,
    refusal,
    complete: (itemId, evidence) => void item('checklist_item_complete', itemId, evidence === null ? {} : { evidence }),
    skip: (itemId, reason) => void item('checklist_item_skip', itemId, reason === undefined ? {} : { reason }),
    reopen: (itemId) => void item('checklist_item_reopen', itemId, {}),
    write,
    run: (itemId, calls) => void runCalls(itemId, calls),
    changed: (words, back) => {
      if (view !== null && view.period !== shown.current) return void loadOverview();
      setSaid(words ?? null);
      setUndo(back === undefined ? null : () => back);
      keys.through();
      void reload();
    },
  };

  const runCalls = async (itemId: string, calls: ActCall[]) => {
    if (view === null) return;
    setWorking(true);
    setRefusal(null);
    setSaid(null);
    setUndo(null);
    let previous: Record<string, unknown> | null = null;
    for (const call of calls) {
      let input = typeof call.input === 'function' ? call.input(previous) : call.input;
      if (call.verb === 'close_year' && input.runId === '') {
        const run = await ensureRun(view);
        if (typeof run !== 'string') {
          setWorking(false);
          setRefusal({ itemId, code: run.error, detail: null });
          return;
        }
        input = { ...input, runId: run };
      }
      const { body } = await client.call(call.verb, { workspaceId, ...input, idempotencyKey: keys.keyFor([itemId, call.verb, input]) });
      keys.settle([itemId, call.verb, input], body, 'part');
      if (!live.current) return;
      if (isErr(body)) {
        setWorking(false);
        if (view.period === shown.current) setRefusal({ itemId, code: body.error, detail: refusalDetailOf(body), kinds: parseYearDrafts(body.kinds) });
        await reload();
        return;
      }
      previous = body as Record<string, unknown>;
      if (call.verb === 'close_year') setSaid(yearClosed(view.period, previous));
    }
    keys.through();
    setWorking(false);
    await reload();
  };

  /** The year's result in the unit the engine named; both halves or neither, never a figure under a guessed CHF. */
  const yearClosed = (year: string, body: Record<string, unknown>): ReactNode => {
    const result = typeof body.result === 'number' && typeof body.baseCurrency === 'string' && body.baseCurrency !== '' ? { minor: body.result, currency: body.baseCurrency } : null;
    if (result !== null) setSealed((s) => ({ ...s, [year]: result }));
    const entry = typeof body.closingEntryId === 'string' ? body.closingEntryId : typeof body.carryEntryId === 'string' ? body.carryEntryId : null;
    return (
      <>
        {t('period.yearClosed', { period: year })}
        {result !== null && (
          <>
            {' '}
            {t('period.yearResult')}: <span className="t-money">{formatMoney(result.minor, result.currency)}</span>
          </>
        )}
        {entry !== null && (
          <>
            {' '}
            <Link className="link-inline" to={entryHref(entry)}>
              {t('period.viewCarryEntry')}
            </Link>
          </>
        )}
      </>
    );
  };

  /** «Direkt abschliessen»: only with a fresh, readable answer that no guided year-end is open for the year. */
  const closeDirect = async (year: string, answer: Record<string, unknown>) => {
    setWorking(true);
    setFailed(null);
    const { body } = await client.call('checklist_list', { workspaceId, templateId: YEAR_CLOSE_TEMPLATE_ID, status: 'open' });
    if (!live.current) return;
    const runs = isErr(body) ? null : parseRunList(body);
    setWorking(false);
    if (runs === null) return setFailed(t('period.runsUnknown'));
    if (runs.some((r) => r.periodLabel === year)) {
      setStrip(null);
      setFailed(t('period.yearCloseRunNote', { year }));
      return void reload();
    }
    await lockWrite('close_year', { year, ...answer }, (body) => yearClosed(year, body));
  };

  const abandon = async (reason: string | undefined) => {
    if (view === null || view.run === null) return;
    setWorking(true);
    setRefusal(null);
    const { body } = await client.call('checklist_abandon', { workspaceId, runId: view.run.runId, ...(reason === undefined ? {} : { reason }), idempotencyKey: keys.keyFor(['checklist_abandon', view.run.runId]) });
    keys.settle(['checklist_abandon', view.run.runId], body);
    if (!live.current) return;
    setWorking(false);
    if (view.period !== shown.current) return;
    if (isErr(body)) return setRefusal({ itemId: null, code: body.error, detail: null });
    setAbandoning(false);
    await reload();
  };

  // --- the head ---------------------------------------------------------------------------------
  const shortName = view === null ? '' : view.kind === 'year' ? view.period : cal.calendar(view.period).replace(/ \d{4}$/, '');
  const needs = (right: string): Off => ({ reason: t('closing.needsRight', { right: t(`closing.right.${right}`) }), lock: true });
  const seal = view?.checklist.items.find((i) => i.itemId === 'year_sealed') ?? null;
  const itemName = (id: string): string => (knownKey(`checklists.item.${id}`) ? t(`checklists.item.${id}`) : id);

  const headAct = (v: PeriodView): ReactNode => {
    // A filed month that still takes closing entries is closed to the rest like any other (D327).
    if (v.lock !== null && !v.lock.takesClosingEntries) {
      // A month under the year's lock opens with the year, and the year's own soft lock is a step of its year-end.
      if (v.kind === 'month' && v.lock.scope === 'year') return null;
      const reopenMonth = <ActButton label={t('closing.head.reopen', { period: shortName })} off={canPeriods ? null : needs('periods')} busy={working} onClick={() => void lockWrite('reopen_month', { period: v.period }, () => t('period.monthReopened', { period: cal.calendar(v.period) }))} />;
      if (v.lock.kind === 'soft' && v.kind === 'month') return reopenMonth;
      if (v.lock.kind === 'hard') {
        // A month closed by a person whose VAT return was filed as well: their own lock comes off, the filing stays (D327).
        if (v.lock.reason === 'vat_filed' && v.lock.ownLock === 'soft') return reopenMonth;
        if (v.lock.reason !== null && SEALED_REASONS.has(v.lock.reason) && v.lock.ownLock === null) return null;
        return <ActButton label={t('closing.head.reopen', { period: shortName })} off={canUnlock ? null : needs('unlock')} busy={working} onClick={() => void lockWrite('unlock_period', { period: v.period }, () => t('period.periodUnlocked', { period: cal.calendar(v.period) }))} />;
      }
    }
    const waits: Off | null =
      v.phase === 'running'
        ? { reason: t('closing.head.from', { date: formatDate(lastDayBefore(v.periodEnd, -1)) }) }
        : !canPeriods
          ? needs('periods')
          : v.kind === 'year' && seal !== null && seal.blockedBy !== null
            ? { reason: t('closing.head.waitsFor', { item: itemName(seal.blockedBy) }) }
            : null;
    return <ActButton label={v.kind === 'year' ? t('closing.head.closeYear') : t('closing.head.close', { period: shortName })} off={waits} busy={working} onClick={() => setStrip('close')} />;
  };

  const more: OverflowMenuItem[] = [
    { key: 'log', label: t('closing.more.log'), onSelect: () => navigate('/abschluss?view=log') },
    { key: 'checklists', label: t('closing.more.checklists'), onSelect: () => navigate('/abschluss?view=checklists') },
    ...(view !== null && view.kind === 'year' && view.lock?.kind !== 'hard' && view.phase !== 'running' && (view.run === null || view.run.status !== 'open')
      ? [{ key: 'direct', label: t('period.directClose'), disabled: !canPeriods, onSelect: () => setStrip('direct') }]
      : []),
    ...(view !== null && view.run?.status === 'open' && view.run.templateId === (view.kind === 'year' ? YEAR_CLOSE_TEMPLATE_ID : MONTH_CLOSE_TEMPLATE_ID)
      ? [{ key: 'abandon', label: t('closing.more.restart'), disabled: !canManage, onSelect: () => setAbandoning(true) }]
      : []),
  ];

  const header = (
    <SurfaceHeader
      title={t('closing.title')}
      titleId="closing-title"
      help={<SurfaceHelp surface="Closing" />}
      actions={
        <>
          {view !== null && headAct(view)}
          <OverflowMenu label={t('closing.more.label')} items={more} />
          <ClosingGear workspaceId={workspaceId} onChanged={() => void reload()} />
        </>
      }
    />
  );

  const firstError = overview.status === 'error' ? overview.error : detail.status === 'error' ? detail.error : null;
  if (firstError !== null && DENIED.has(firstError.error)) {
    return (
      <section className="closing" aria-labelledby="closing-title">
        {header}
        <PermissionDenied refusal={firstError} />
      </section>
    );
  }

  // --- the card's facts -------------------------------------------------------------------------
  const facts = (v: PeriodView): ReactNode => {
    // A locked period carries no figure in the list; the card counts its steps, so a close with open steps stays visible.
    const open = v.openSteps ?? (v.lock === null ? 0 : v.steps.filter((s) => s.state === 'open').length);
    if (v.lock !== null) {
      const reason = v.lock.reason !== null && knownKey(`period.reason.${v.lock.reason}`) ? t(`period.reason.${v.lock.reason}`) : v.lock.by?.kind === 'unknown' ? '' : actorName(t, v.lock.by);
      return (
        <>
          <span className="clo-card__fact">
            <LockGlyph size={16} />
            {t(`period.state.${words}.${v.lock.kind}`)}
          </span>
          <span className="clo-dim">{[v.lock.scope === 'year' && v.kind === 'month' ? t('closing.card.withYear') : '', reason, t('closing.card.lockedOn', { date: formatDate(bookDayOf(v.lock.lockedAt)) })].filter((x) => x !== '').join(', ')}</span>
          {open > 0 && <span className="clo-dim">{t(open === 1 ? 'closing.card.leftOpenOne' : 'closing.card.leftOpen', { count: open })}</span>}
        </>
      );
    }
    return (
      <>
        <span className="clo-card__fact">
          {v.phase === 'running' ? t('closing.card.running', { date: formatDate(lastDayBefore(v.periodEnd, -1)) }) : v.phase === 'before_books' ? t('closing.card.beforeBooks') : open === 0 ? t('closing.card.ready') : t(open === 1 ? 'closing.card.openOne' : 'closing.card.open', { count: open })}
        </span>
        {open > 0 && v.dueAt !== null && <span className={v.dueAt < v.today ? 'clo-late' : 'clo-dim'}>{t('closing.until', { date: formatDate(v.dueAt) })}</span>}
      </>
    );
  };

  const locked = view === null || view.lock === null || view.lock.takesClosingEntries ? null : t('closing.locked', { period: cal.calendar(view.period), state: t(`period.state.${words}.${view.lock.kind}`) });

  const body = (s: StepView): ReactNode => {
    if (view === null) return null;
    const here = `/abschluss?period=${view.period}&step=${s.stepId}`;
    const props: StepProps = { workspaceId, view, step: s, locked, here, acts, dock };
    const refused = view.kind === 'month' && refusal !== null && refusal.itemId !== null && s.itemIds.includes(refusal.itemId);
    const plan = <Assign key={`${view.period}:${s.stepId}`} {...props} members={members} />;
    if (s.state === 'waiting' && view.kind === 'month') return <>{plan}<p className="clo-line clo-dim">{t('closing.waits', { period: shortName, date: formatDate(view.periodEnd) })}</p></>;
    if (view.kind === 'year') return <Fragment key={undone}>{plan}<YearStep {...props} sealResult={sealed[view.period] ?? null} /></Fragment>;
    return (
      <Fragment key={undone}>
        {plan}
        {refused && (
          <p role="alert" className="clo-refused">
            {t('checklists.error.refused', { code: refusal?.code ?? '' })}
          </p>
        )}
        {s.stepId === 'bank' && <BankStep {...props} />}
        {s.stepId === 'receipts' && <ReceiptsStep {...props} />}
        {s.stepId === 'entries' && <EntriesStep {...props} />}
        {(s.stepId === 'debtors' || s.stepId === 'creditors') && <OpenItemsStep {...props} />}
        {s.stepId === 'accruals' && <AccrualsStep {...props} />}
        {s.stepId === 'fx' && <FxStep key={view.period} {...props} />}
        {s.stepId === 'vat' && <VatStep {...props} />}
        {s.stepId === 'review' && <ReviewStep {...props} />}
        <Reopen view={view} step={s} acts={acts} />
      </Fragment>
    );
  };

  const stripBox = (v: PeriodView): ReactNode => {
    if (strip === null) return null;
    const open = v.openSteps ?? 0;
    const year = v.kind === 'year';
    const title = t('closing.close.title', { period: year ? t('closing.list.year', { year: v.period }) : cal.calendar(v.period) });
    return (
      <div className="clo-strip" role="group" aria-label={title}>
        <div className="clo-strip__say">
          <p>
            <strong>{title}</strong>
            {open > 0 && <span> {t(open === 1 ? 'closing.close.openOne' : 'closing.close.open', { count: open })}</span>}
            <span> {(year ? closeYearSentence : closeMonthSentence) ?? ''}</span>
          </p>
          {year && v.payoutSales !== null && <PayoutSalesNote sales={v.payoutSales} currency={v.baseCurrency} />}
          {year && v.missingRates !== null && <MissingRatesNote rates={v.missingRates} reason={rateReason} onReason={setRateReason} />}
        </div>
        <div className="clo-strip__acts">
          <button type="button" className="btn btn--ghost" onClick={() => setStrip(null)}>
            {t('period.cancel')}
          </button>
          <button
            type="button"
            className={year ? 'btn btn--accent' : 'btn btn--secondary'}
            data-money-commit={year ? 'close_year' : undefined}
            disabled={working}
            onClick={() => {
              if (!year) return void lockWrite('close_month', { period: v.period }, () => t('period.monthClosed', { period: cal.calendar(v.period) }));
              const answer = { ...missingRatesAnswer(v.missingRates, rateReason), ...payoutSalesAnswer(v.payoutSales) };
              if (strip === 'direct') return void closeDirect(v.period, answer);
              setStrip(null);
              void runCalls('year_sealed', [{ verb: 'close_year', input: { year: v.period, runId: v.run?.runId ?? '', ...answer } }]);
            }}
          >
            {year && v.missingRates?.mode === 'refuse' ? t('checklists.seal.override') : open > 0 || (year && (v.missingRates !== null || v.payoutSales !== null)) ? t('closing.close.anyway') : t('closing.close.confirm')}
          </button>
        </div>
      </div>
    );
  };

  const page = (
    <section className="closing" aria-labelledby="closing-title">
      {header}
      {firstError !== null && <ErrorBanner error={firstError} onRetry={() => void reload()} />}
      {view !== null && stripBox(view)}
      <div className="clo-two">
        {(!narrow || picking) && months !== null && (
          <PeriodList
            overview={months}
            selected={period}
            onSelect={(p) => {
              setPicking(false);
              go({ period: p });
            }}
            onYear={(y) => {
              listYear.current = y;
              void loadOverview();
            }}
          />
        )}
        {!narrow && months === null && firstError === null && <Skeleton rows={8} height={20} labelKey="closing.loading" />}
        {detail.status === 'loading' && firstError === null && (
          <div className="clo-card">
            <Skeleton rows={8} height={24} labelKey="closing.loading" />
          </div>
        )}
        {view !== null && (
          <div className="clo-card" data-period={view.period} data-phase={view.phase}>
            <div className="clo-card__head">
              {narrow ? (
                <h2>
                  <button type="button" className="clo-pick" aria-expanded={picking} onClick={() => setPicking((x) => !x)}>
                    {view.kind === 'year' ? t('closing.list.year', { year: view.period }) : cal.calendar(view.period)}
                    <ChevronDownGlyph size={16} />
                  </button>
                </h2>
              ) : (
                <h2>{view.kind === 'year' ? t('closing.list.year', { year: view.period }) : cal.calendar(view.period)}</h2>
              )}
              {facts(view)}
              <span className="clo-said" role="status">
                {said !== null && said !== undefined && (
                  <>
                    <DoneCheckGlyph size={16} className="clo-ok" />
                    <span>{said}</span>
                    {undo !== null && (
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => void undo().then(() => setUndone((n) => n + 1))}>
                        {t('closing.undo')}
                      </button>
                    )}
                  </>
                )}
              </span>
            </div>
            {failed !== null && (
              <div role="alert" className="clo-failed">
                {failed}
              </div>
            )}
            {view.kind === 'year' && step !== 'seal' && refusal !== null && refusal.itemId === 'year_sealed' && (
              <div role="alert" className="clo-failed">
                {refused({ ok: false, error: refusal.code, ...(refusal.detail === null ? {} : { period: refusal.detail }) } as Err, refusal.kinds ?? [])}
              </div>
            )}
            <StepTable view={view} planned={(s) => plannedName(t, members, s.assignment)} plans={canManage} openStep={step} onOpen={(id) => go({ step: id })} narrow={narrow} render={body} />
          </div>
        )}
      </div>
      {abandoning && view !== null && (
        <ReasonDialog
          open
          onClose={() => setAbandoning(false)}
          title={t('checklists.abandon.title', { period: cal.calendar(view.period) })}
          label={t('checklists.abandon.reason')}
          consequence={t('checklists.abandon.consequence')}
          action={t('checklists.abandon.action')}
          workingLabel={t('checklists.abandon.working')}
          refusal={refusal !== null && refusal.itemId === null ? refusal.code : null}
          working={working}
          danger
          onConfirm={(reason) => void abandon(reason)}
        />
      )}
    </section>
  );
  return <Workspace panel={<div ref={setDock} className="clo-dock" />}>{page}</Workspace>;
}

export default Closing;
