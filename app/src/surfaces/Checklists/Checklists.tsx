/**
 * «Andere Checklisten» at `/abschluss?view=checklists` (G22 §11.6): the runs that are no month and no year (MWST, Lohn)
 * plus the abandoned ones, and with `/abschluss?run=<id>` one run. A month's or a year's own run IS the page
 * «Abschluss», so its address leads there, on its period. Five states on
 * both: loading skeleton rows, empty (naming the period kinds, never the literal Quartal), error with
 * retry, success, and the padlock naming the missing right. Writes run through the shared client:
 * the checklist verbs (`checklist_start`, `checklist_item_complete`, `checklist_item_skip`,
 * `checklist_item_reopen`, `checklist_abandon`) behind `manage_checklists`, and since leg 2 the
 * DOMAIN verbs a posting row calls (post_fx_revaluation, accrual_post, provision_post,
 * vat_settlement_post, lock_period, close_month, close_year and their reversals) under their own
 * gates, one after another, stopping on the first refusal so the row reports what posted and what
 * did not (design row 6.7). The detail re-reads after every write so the live derivation (a check
 * that flipped, a probe that found its artefact, a stale sign-off) is what the screen shows.
 *
 * `?start=<template>[&year=YYYY]` (D152, 04.10.2026) opens the Start dialog on that template, and for
 * the year close on that year when the dialog offers it. The params are consumed once and dropped from the URL, so a
 * reload does not reopen the dialog.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useCan, CAP } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { OverflowMenu } from '../../components/OverflowMenu';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { StartDialog } from './Dialogs';
import { RunDetail, type ActCall, type Evidence } from './RunDetail';
import { bookedState, useWriteKeys } from '../Closing/writeKeys';
import {
  autostartTemplateOf,
  lastEndedMonths,
  lastEndedPeriod,
  lastEndedYears,
  MONTH_CLOSE_TEMPLATE_ID,
  LOHN_MONAT_TEMPLATE_ID,
  parsePeriods,
  parseRun,
  parseRunList,
  periodTitle,
  TEMPLATE_IDS,
  todayIso,
  VAT_PERIOD_TEMPLATE_ID,
  YEAR_CLOSE_TEMPLATE_ID,
  type PeriodOption,
  type RunSummary,
  type RunView,
  type TemplateId,
  parseYearDrafts,
  refusalDetailOf,
  type YearDraftView,
} from './model';
import './Checklists.css';

type ListState =
  | { status: 'loading' }
  | { status: 'denied' }
  | { status: 'error' }
  | { status: 'loaded'; runs: RunSummary[] };

type DetailState =
  | { status: 'loading' }
  | { status: 'denied' }
  | { status: 'error' }
  | { status: 'missing' }
  | { status: 'loaded'; run: RunView };

const LIST = '/abschluss?view=checklists';
const runAddress = (runId: string): string => `/abschluss?run=${encodeURIComponent(runId)}`;
/** A month's and a year's own run: the page «Abschluss» shows it, unless it was given up. */
const onClosingPage = (r: { templateId: string; status: string }): boolean => (r.templateId === MONTH_CLOSE_TEMPLATE_ID || r.templateId === YEAR_CLOSE_TEMPLATE_ID) && r.status !== 'abandoned';

const DENIED = new Set(['permission_denied', 'forbidden']);

const NO_RUNS: readonly RunSummary[] = [];
const runKey = (r: RunSummary): string => r.runId;

/** The base currency the run's figures are in: read off the first read that names it, `CHF` until one does. */
function currencyOf(run: RunView): string {
  for (const item of run.items) {
    const named = item.previewResult?.payload?.baseCurrency;
    if (typeof named === 'string' && named !== '') return named;
  }
  return 'CHF';
}

export function Checklists() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = usePageParams();
  const runId = searchParams.get('run');
  const startParam = searchParams.get('start');
  const yearParam = searchParams.get('year');
  const canManage = useCan(CAP.manageChecklists);
  const canFile = useCan(CAP.vatFile);
  const canPost = useCan(CAP.post);
  const canPeriods = useCan(CAP.managePeriods);

  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [detail, setDetail] = useState<DetailState>({ status: 'loading' });
  // While a read is under way the state read last stands.
  const booked = useRef('');
  if (detail.status === 'loaded') booked.current = bookedState(detail.run.items);
  const keys = useWriteKeys(booked.current);
  const [starting, setStarting] = useState(false);
  const [vatPeriods, setVatPeriods] = useState<PeriodOption[]>([]);
  const [startRefusal, setStartRefusal] = useState<{ code: string; periods: string[]; runId: string | null } | null>(null);
  /** What the Start dialog opens on: the template and, where it applies, the period (`?start=`). */
  const [startPreset, setStartPreset] = useState<{ templateId: TemplateId; period: string | null } | null>(null);
  /**
   * The year-close result the seal returned in THIS session, per run: `close_year` answers `result`
   * with the `baseCurrency` it is denominated in, and the seal row shows exactly that, the figure
   * the Periods banner shows. The engine's seal probe carries no figure, so after a reload the row
   * shows the seal without it rather than a figure recomputed from somewhere else.
   */
  const [sealResults, setSealResults] = useState<Record<string, { minor: number; currency: string }>>({});
  const [abandoning, setAbandoning] = useState(false);
  const [working, setWorking] = useState(false);
  const [refusal, setRefusal] = useState<{ itemId: string | null; code: string; detail: string | null; kinds?: YearDraftView[] } | null>(null);

  const loadList = useCallback(async () => {
    if (workspaceId === null) return;
    setList({ status: 'loading' });
    const { body } = await client.call('checklist_list', { workspaceId });
    if (isErr(body)) {
      setList({ status: DENIED.has(body.error) ? 'denied' : 'error' });
      return;
    }
    const runs = parseRunList(body);
    setList(runs === null ? { status: 'error' } : { status: 'loaded', runs: runs.filter((r) => !onClosingPage(r)) });
  }, [client, workspaceId]);

  const loadDetail = useCallback(async () => {
    if (workspaceId === null || runId === null) return;
    setDetail((prev) => (prev.status === 'loaded' ? prev : { status: 'loading' }));
    const { body } = await client.call('checklist_get', { workspaceId, runId });
    if (isErr(body)) {
      setDetail({ status: DENIED.has(body.error) ? 'denied' : body.error === 'not_found' ? 'missing' : 'error' });
      return;
    }
    const run = parseRun(body);
    setDetail(run === null ? { status: 'error' } : { status: 'loaded', run });
  }, [client, workspaceId, runId]);

  useEffect(() => {
    if (runId === null) void loadList();
    else {
      setDetail({ status: 'loading' });
      void loadDetail();
    }
  }, [runId, loadList, loadDetail]);

  // --- start ------------------------------------------------------------------------------------
  const today = todayIso();
  const periodsFor = useCallback(
    (templateId: TemplateId): PeriodOption[] => {
      if (templateId === VAT_PERIOD_TEMPLATE_ID) return vatPeriods.filter((p) => p.periodEnd < today);
      if (templateId === MONTH_CLOSE_TEMPLATE_ID || templateId === LOHN_MONAT_TEMPLATE_ID) return lastEndedMonths(today, 6);
      return lastEndedYears(today, 3);
    },
    [vatPeriods, today],
  );
  const defaultPeriodFor = useCallback(
    (templateId: TemplateId): string | null => (templateId === VAT_PERIOD_TEMPLATE_ID ? (lastEndedPeriod(vatPeriods, today)?.label ?? null) : (periodsFor(templateId)[0]?.label ?? null)),
    [vatPeriods, today, periodsFor],
  );

  const openStart = async (preset: { templateId: TemplateId; period: string | null } | null = null) => {
    if (workspaceId === null) return;
    setStartRefusal(null);
    setStartPreset(preset);
    const year = today.slice(0, 4);
    const { body } = await client.call('vat_periods', { workspaceId, year });
    if (isErr(body)) {
      // No A05 yet: the MWST-Periode has no periods to offer, the close templates still do.
      setVatPeriods([]);
    } else {
      const parsed = parsePeriods(body) ?? [];
      const prior = await client.call('vat_periods', { workspaceId, year: String(Number(year) - 1) });
      const priorParsed = isErr(prior.body) ? [] : (parsePeriods(prior.body) ?? []);
      setVatPeriods([...priorParsed, ...parsed]);
    }
    setStarting(true);
  };

  // `?start=` (see the file docblock): once the list has loaded and the actor may start a run, open
  // the dialog on the named template (and year), then drop the params. An unknown template, or an
  // actor without manage_checklists, gets the plain list: the params never invent a control.
  const consumedStart = useRef(false);
  useEffect(() => {
    if (consumedStart.current || startParam === null || runId !== null || list.status !== 'loaded') return;
    consumedStart.current = true;
    const templateId = (TEMPLATE_IDS as readonly string[]).includes(startParam) ? (startParam as TemplateId) : null;
    setSearchParams({ view: 'checklists' }, { replace: true });
    if (templateId === null || !canManage) return;
    const period = templateId === YEAR_CLOSE_TEMPLATE_ID && yearParam !== null && /^\d{4}$/.test(yearParam) ? yearParam : null;
    void openStart({ templateId, period });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startParam, yearParam, runId, list.status, canManage]);

  const start = async (templateId: TemplateId, period: string) => {
    if (workspaceId === null) return;
    setWorking(true);
    const what = ['checklist_start', templateId, period];
    const { body } = await client.call('checklist_start', { workspaceId, templateId, period, idempotencyKey: keys.keyFor(what) });
    keys.settle(what, body);
    setWorking(false);
    if (isErr(body)) {
      const listed = Array.isArray(body.periods) ? (body.periods as unknown[]).filter((p): p is string => typeof p === 'string') : [];
      const blocking = body.yearRunId ?? body.runId;
      setStartRefusal({ code: body.error, periods: typeof body.period === 'string' && body.error === 'period_filed' ? [body.period] : listed, runId: typeof blocking === 'string' ? blocking : null });
      return;
    }
    setStarting(false);
    const started = parseRun(body);
    if (started !== null) navigate(runAddress(started.runId));
    else void loadList();
  };

  // --- the item writes --------------------------------------------------------------------------
  const write = async (verb: 'checklist_item_complete' | 'checklist_item_skip' | 'checklist_item_reopen' | 'checklist_abandon', itemId: string | null, input: Record<string, unknown>) => {
    if (workspaceId === null || runId === null) return;
    setWorking(true);
    setRefusal(null);
    const what = [verb, runId, input];
    const { body } = await client.call(verb, { workspaceId, runId, ...input, idempotencyKey: keys.keyFor(what) });
    keys.settle(what, body);
    setWorking(false);
    if (isErr(body)) {
      const detailValue = typeof body.exportedAt === 'string' ? body.exportedAt : typeof body.attestedOn === 'string' ? body.attestedOn : null;
      setRefusal({ itemId, code: body.error, detail: detailValue });
      return;
    }
    await loadDetail();
  };

  /**
   * The domain verbs of a posting row, one after another under their own gates. A refusal stops the
   * sequence and lands on the row with its code; what posted before it stays posted (a reversing
   * entry is the only way back), and the re-read shows the row's real state.
   */
  const act = async (itemId: string, calls: ActCall[]) => {
    if (workspaceId === null || runId === null) return;
    setWorking(true);
    setRefusal(null);
    let previous: Record<string, unknown> | null = null;
    for (const call of calls) {
      const input = typeof call.input === 'function' ? call.input(previous) : call.input;
      const what = [itemId, call.verb, input];
      const { body } = await client.call(call.verb, { workspaceId, ...input, idempotencyKey: keys.keyFor(what) });
      keys.settle(what, body, 'part');
      if (isErr(body)) {
        setWorking(false);
        setRefusal({ itemId, code: body.error, detail: refusalDetailOf(body), kinds: parseYearDrafts(body.kinds) });
        await loadDetail();
        return;
      }
      previous = body as Record<string, unknown>;
      // The seal's answer names its result and the unit it is in (yearClose.ts). Both halves or
      // neither: a figure under a guessed CHF is the defect the Periods base-currency suite guards.
      if (call.verb === 'close_year' && typeof previous.result === 'number' && typeof previous.baseCurrency === 'string' && previous.baseCurrency !== '') {
        const sealed = { minor: previous.result, currency: previous.baseCurrency };
        setSealResults((r) => ({ ...r, [runId]: sealed }));
      }
    }
    keys.through();
    setWorking(false);
    await loadDetail();
  };

  const currency = useMemo(() => (detail.status === 'loaded' ? currencyOf(detail.run) : 'CHF'), [detail]);

  // --- the list ---------------------------------------------------------------------------------
  const columns = useMemo<TableColumn<RunSummary>[]>(
    () => [
      {
        key: 'title',
        header: t('checklists.column.checklist'),
        name: true,
        fill: true,
        value: (r) => t('checklists.run.title', { template: r.templateLabel, period: periodTitle(r.periodLabel) }),
        render: (r) => (
          <span className="chk-run" data-status={r.status} data-template={r.templateId}>
            {t('checklists.run.title', { template: r.templateLabel, period: periodTitle(r.periodLabel) })}
          </span>
        ),
      },
      {
        key: 'range',
        header: t('checklists.column.period'),
        kind: 'date',
        value: (r) => r.periodStart,
        render: (r) => `${formatDate(r.periodStart)} ${t('checklists.rangeTo')} ${formatDate(r.periodEnd)}`,
      },
      { key: 'auto', header: t('checklists.column.start'), kind: 'category', value: (r) => (autostartTemplateOf(r.createdBy) !== null ? t('checklists.run.auto') : null) },
      { key: 'status', header: t('checklists.column.status'), kind: 'status', value: (r) => t(`checklists.runStatus.${r.status}`) },
      {
        key: 'progress',
        header: t('checklists.column.progress'),
        value: (r) => (r.status === 'open' ? t('checklists.run.progress', { done: r.doneCount + r.skippedCount, total: r.itemCount }) : null),
        sortable: false,
        filterable: false,
      },
    ],
    [t],
  );
  const groupRuns = useCallback(
    (runs: readonly RunSummary[]) =>
      (['open', 'done', 'abandoned'] as const)
        .map((status) => ({ status, rows: runs.filter((r) => r.status === status) }))
        .filter((g) => g.rows.length > 0)
        .map((g) => ({ key: g.status, header: t(`checklists.group.${g.status}`, { count: g.rows.length }), rows: g.rows })),
    [t],
  );
  const runList = useTableList<RunSummary>({ id: 'checklist-runs', columns, rows: list.status === 'loaded' ? list.runs : NO_RUNS, rowKey: runKey, loads: 'all', group: groupRuns });

  if (workspaceId === null) return <NoWorkspaceState />;

  const loaded = runId !== null && detail.status === 'loaded' ? detail.run : null;
  if (loaded !== null && onClosingPage(loaded)) return <Navigate to={`/abschluss?period=${encodeURIComponent(loaded.periodLabel)}`} replace />;

  const header = (
    <SurfaceHeader
      title={loaded === null ? t('closing.more.checklists') : t('checklists.run.title', { template: loaded.templateLabel, period: periodTitle(loaded.periodLabel) })}
      titleId="checklists-title"
      back={runId === null ? { path: '/abschluss', label: t('closing.title') } : { path: LIST, label: t('closing.more.checklists') }}
      help={<SurfaceHelp surface="Checklists" />}
      {...(runId === null && list.status === 'loaded' ? runList.count : {})}
      titleAside={loaded === null ? undefined : <span className="chk-run-progress">{t('checklists.run.progress', { done: loaded.doneCount + loaded.skippedCount, total: loaded.itemCount })}</span>}
      actions={
        runId === null && list.status === 'loaded' ? (
          <>
            {canManage && (
              <button type="button" className="btn btn--primary" onClick={() => void openStart(null)}>
                {t('checklists.start.action')}
              </button>
            )}
            <TableGear />
          </>
        ) : loaded !== null && loaded.status === 'open' ? (
          <OverflowMenu label={t('closing.more.label')} items={[{ key: 'abandon', label: t('checklists.act.abandon'), danger: true, disabled: !canManage, onSelect: () => setAbandoning(true) }]} />
        ) : undefined
      }
    />
  );

  // --- detail -----------------------------------------------------------------------------------
  if (runId !== null) {
    return (
      <section className="checklists" aria-labelledby="checklists-title">
        {header}
        {detail.status === 'loading' && (
          <Skeleton rows={6} labelKey="checklists.loading" />
        )}
        {detail.status === 'denied' && <PermissionDenied body={t('checklists.denied.read')} />}
        {detail.status === 'error' && <ErrorBanner message={t('checklists.error.transport')} context="read" onRetry={() => void loadDetail()} />}
        {detail.status === 'missing' && (
          <EmptyState title={t('checklists.missing.title')} hint={t('checklists.missing.hint')} action={{ label: t('checklists.backToList'), to: LIST }} />
        )}
        {detail.status === 'loaded' && (
          <RunDetail
            run={detail.run}
            workspaceId={workspaceId}
            canManage={canManage}
            canFile={canFile}
            canPost={canPost}
            canPeriods={canPeriods}
            working={working}
            currency={currency}
            sealResult={sealResults[detail.run.runId] ?? null}
            refusal={refusal}
            onComplete={(itemId, evidence: Evidence | null) => void write('checklist_item_complete', itemId, evidence === null ? { itemId } : { itemId, evidence })}
            onSkip={(itemId, reason) => void write('checklist_item_skip', itemId, { itemId, ...(reason === undefined ? {} : { reason }) })}
            onReopen={(itemId) => void write('checklist_item_reopen', itemId, { itemId })}
            onAbandon={(reason) => void write('checklist_abandon', null, reason === undefined ? {} : { reason })}
            onAct={(itemId, calls) => void act(itemId, calls)}
            onReload={() => void loadDetail()}
            abandoning={abandoning}
            onAbandoning={setAbandoning}
          />
        )}
      </section>
    );
  }

  // --- list -------------------------------------------------------------------------------------
  const noneOpen = list.status === 'loaded' && !list.runs.some((r) => r.status === 'open');

  return (
    <section className="checklists" aria-labelledby="checklists-title">
      {header}
      {list.status === 'loading' && (
        <Skeleton rows={4} labelKey="checklists.loading" />
      )}
      {list.status === 'denied' && <PermissionDenied body={t('checklists.denied.read')} />}
      {list.status === 'error' && <ErrorBanner message={t('checklists.error.transport')} context="read" onRetry={() => void loadList()} />}
      {list.status === 'loaded' && list.runs.length === 0 && (
        <EmptyState
          title={t('checklists.empty.title')}
          hint={t('checklists.empty.hint', { year: String(Number(today.slice(0, 4)) - 1) })}
          {...(canManage ? { action: { label: t('checklists.start.action'), onClick: () => void openStart(null) } } : {})}
        />
      )}
      {list.status === 'loaded' && list.runs.length > 0 && (
        <div className="chk-groups">
          {noneOpen && (
            <>
              <h2 className="chk-group-title">{t('checklists.group.open', { count: 0 })}</h2>
              <p className="chk-group-empty">{t('checklists.group.openEmpty')}</p>
            </>
          )}
          <DataTable
            list={runList}
            caption={t('closing.more.checklists')}
            rowHref={(r) => runAddress(r.runId)}
            collapsibleGroups
            defaultCollapsedGroups={['done', 'abandoned']}
          />
        </div>
      )}
      {starting && (
        <StartDialog
          open
          onClose={() => setStarting(false)}
          initialTemplateId={startPreset?.templateId}
          initialPeriod={startPreset?.period ?? null}
          periodsFor={periodsFor}
          defaultPeriodFor={defaultPeriodFor}
          refusal={startRefusal?.code ?? null}
          refusalPeriods={startRefusal?.periods ?? []}
          refusalRunId={startRefusal?.runId ?? null}
          working={working}
          onStart={(templateId, period) => void start(templateId, period)}
        />
      )}
      {!starting && startRefusal !== null && startRefusal.code === 'needs_vat_config' && (
        <ErrorBanner message={t('checklists.start.needsConfig')} />
      )}
    </section>
  );
}

export { YEAR_CLOSE_TEMPLATE_ID };
export default Checklists;
