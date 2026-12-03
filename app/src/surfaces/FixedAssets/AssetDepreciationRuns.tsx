/**
 * H04, Fixed Assets -> Depreciation Runs (`/depreciation-runs`): the controlled period-end process
 * that POSTS depreciation. Unlike the H03 Depreciation screen (which only previews), this surface
 * creates a DRAFT run for a period, shows the proposed per-asset expense for review, POSTS it once as a
 * balanced GL journal, and REVERSES a posted run when a material error is found.
 *
 * The numbers come straight from the engine (asset_depreciation_run_create returns the calculated
 * lines), so the review table can never disagree with what the post will book. Amounts are Rappen
 * formatted to CHF exactly as the register does. Status is glyph + text + a weight/border badge, never
 * colour alone (WCAG 2.2 AA, DESIGN.md: one accent). No new colour token.
 *
 * D241 (area 11, rows an-run-yearly, an-run-granularity, an-run-filters, an-ch-nachholung, Studio half): a run
 * covers a month, a quarter or a year (`YYYY-MM`, `YYYY-Qn`, `YYYY`), may be limited to one category or one cost
 * centre, and books one line per asset or one per account. The frequency and the granularity start from the
 * workspace settings `assets.run_frequency` and `assets.run_granularity` where the workspace has them. A month
 * an asset was never charged for (`warnings: period_gap`) is named before the run is posted.
 *
 * D241 an-ch-private-use: while `assets.private_use` is on, the header opens the Privatanteil of the business
 * vehicles (`AssetPrivateShare.tsx`), the same period act as a run: preview, book once, reverse.
 *
 * Every write carries a fresh idempotency key, so a double click never double-posts (the engine is the
 * real guard: a re-post of a posted run returns the same result and books nothing further).
 */
import { MonthField } from './MonthField';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT, useTStrict } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, Skeleton } from '../../components/states';
import { Field } from '../../components/Field';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';
import { useCalendarFormat } from '../../lib/format';
import { Modal } from '../../components/Modal';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { Segmented } from '../../components/Segmented';
import { Select } from '../../components/Select';
import './FixedAssets.css';
import { ASSET_SETTINGS_HREF } from './assetSettings';
import { PrivateShareDrawer } from './AssetPrivateShare';

const newKey = () => crypto.randomUUID();

/** Posting a run and reversing one are consequential money-path questions: the role travels to the
 * shared Modal as a prop, never as a literal attribute the modal-role guard would read on a component. */
const ALERT_DIALOG = 'alertdialog' as const;
/** The engine verb the H04 post books through. C4 ConsequenceLine resolves its dial sentence from this;
 * the verb currently carries NO dialCapability in command-source, so ConsequenceLine renders nothing
 * (a NEEDS-ENGINE-DATA gap): when the engine dials the verb, the sentence appears with no UI change. */
const POST_VERB = 'asset_depreciation_run_post';
// K-71: format through the shared `formatMoney` so de-CH thousands grouping is applied once, in one
// place. A depreciation run posts in the workspace base currency and carries no per-row currency, so
// the base (CHF) is passed explicitly rather than assumed inside the formatter.
const money = (rappen: number): string => formatMoney(rappen, 'CHF');
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^\d{4}$/;

function currentPeriod(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** D241 (an-run-yearly): how much one run covers. */
export type RunFrequency = 'month' | 'quarter' | 'year';
export const RUN_FREQUENCIES: readonly RunFrequency[] = ['month', 'quarter', 'year'];

/** The run period the engine takes: `YYYY-MM`, `YYYY-Qn` or `YYYY`; null while incomplete. */
export function runPeriod(frequency: RunFrequency, month: string, year: string, quarter: string): string | null {
  if (frequency === 'month') return PERIOD_RE.test(month) ? month : null;
  if (!YEAR_RE.test(year)) return null;
  if (frequency === 'year') return year;
  return /^[1-4]$/.test(quarter) ? `${year}-Q${quarter}` : null;
}

/** The setting value of `assets.run_frequency` as this form's frequency; anything else is the month. */
export function frequencyOf(value: unknown): RunFrequency {
  if (value === 'yearly' || value === 'year') return 'year';
  if (value === 'quarterly' || value === 'quarter') return 'quarter';
  return 'month';
}

/** D241 (an-ch-nachholung): a month an asset was never charged for, as the run answers it. */
export interface PeriodGap {
  assetId: string;
  assetNumber: string;
  months: string[];
}

export function parseGaps(body: unknown): PeriodGap[] {
  const rows = (body as { warnings?: unknown })?.warnings;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && r.code === 'period_gap')
    .map((r) => ({
      assetId: typeof r.assetId === 'string' ? r.assetId : '',
      assetNumber: typeof r.assetNumber === 'string' ? r.assetNumber : '',
      months: Array.isArray(r.months) ? r.months.filter((m): m is string => typeof m === 'string') : [],
    }))
    .filter((g) => g.months.length > 0);
}

interface RunSummary {
  id: string;
  period: string;
  status: string;
  totalAmountRappen: number;
  assetCount: number;
  postedAt: string | null;
  journalEntryId: string | null;
}

interface RunLine {
  id: string;
  assetId: string;
  assetNumber: string | null;
  amountRappen: number;
  accumulatedBeforeRappen: number;
  accumulatedAfterRappen: number;
  nbvAfterRappen: number;
  isFinal: boolean;
  /** The production figure behind a units_of_production amount; null for every other method. */
  unitsProduced: number | null;
  /** D241: the first month and the number of months the line charges (one on a monthly run). */
  fromPeriod: string | null;
  months: number | null;
}

/** An eligible asset that produced no line, and the engine's reason. Shown, never swallowed: an asset
 * that drops out of a period-end run is exactly the thing a bookkeeper must not discover in April. */
interface SkippedAsset {
  assetId: string;
  assetNumber: string;
  reason: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

function parseRuns(body: unknown): RunSummary[] {
  const rows = (body as { runs?: unknown })?.runs;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: str(r.id),
      period: str(r.period),
      status: str(r.status) || 'draft',
      totalAmountRappen: num(r.totalAmountRappen),
      assetCount: num(r.assetCount),
      postedAt: typeof r.postedAt === 'string' ? r.postedAt : null,
      journalEntryId: typeof r.journalEntryId === 'string' ? r.journalEntryId : null,
    }))
    .filter((r) => r.id !== '');
}

function parseLines(body: unknown): RunLine[] {
  const rows = (body as { lines?: unknown })?.lines;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({
      id: str(r.id),
      assetId: str(r.assetId),
      assetNumber: typeof r.assetNumber === 'string' ? r.assetNumber : null,
      amountRappen: num(r.amountRappen),
      accumulatedBeforeRappen: num(r.accumulatedBeforeRappen),
      accumulatedAfterRappen: num(r.accumulatedAfterRappen),
      nbvAfterRappen: num(r.nbvAfterRappen),
      isFinal: r.isFinal === true,
      unitsProduced: typeof r.unitsProduced === 'number' ? r.unitsProduced : null,
      fromPeriod: typeof r.fromPeriod === 'string' ? r.fromPeriod : null,
      months: typeof r.months === 'number' ? r.months : null,
    }));
}

function parseSkipped(body: unknown): SkippedAsset[] {
  const rows = (body as { skipped?: unknown })?.skipped;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
    .map((r) => ({ assetId: str(r.assetId), assetNumber: str(r.assetNumber), reason: str(r.reason) }))
    .filter((r) => r.assetId !== '');
}

export function AssetDepreciationRuns() {
  const t = useT();
  const tStrict = useTStrict();
  const cal = useCalendarFormat();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canPost = can(CAP.post);

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const [period, setPeriod] = useState(currentPeriod());
  // D241: the frequency, the year and quarter of a longer run, the filters and the granularity.
  const [frequency, setFrequency] = useState<RunFrequency>('month');
  const [year, setYear] = useState(currentPeriod().slice(0, 4));
  const [quarter, setQuarter] = useState(String(Math.floor(new Date().getUTCMonth() / 3) + 1));
  const [categoryId, setCategoryId] = useState('');
  const [costCenterId, setCostCenterId] = useState('');
  const [granularity, setGranularity] = useState<'detailed' | 'summarised'>('detailed');
  const [categories, setCategories] = useState<{ value: string; label: string }[]>([]);
  const [costCenters, setCostCenters] = useState<{ value: string; label: string }[]>([]);
  const [gaps, setGaps] = useState<PeriodGap[]>([]);
  const runPeriodValue = runPeriod(frequency, period, year, quarter);
  const [draft, setDraft] = useState<{
    /** Null when the period had nothing to charge: no run header is persisted in that case. */
    run: RunSummary | null;
    lines: RunLine[];
    empty: boolean;
    skipped: SkippedAsset[];
    /** Set when the period is empty because a posted run already charged it. */
    alreadyPostedRunId: string | null;
  } | null>(null);
  // Production figures the operator types for the units-tracked assets a calculation reported as
  // missing them. Kept as raw strings so a half-typed field is not silently read as a number.
  const [units, setUnits] = useState<Record<string, string>>({});
  // Money finding b: `staleAssetIds` are the engine's (asset_depreciation_run_get): a draft line whose asset was
  // disposed or archived since the draft was calculated. The post would refuse it, so Verbuchen is off.
  const [selected, setSelected] = useState<{ run: RunSummary; lines: RunLine[]; staleAssetIds: string[] } | null>(null);
  // UI pass 25.11.2026 (pick A): the run whose lines open below its own row.
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [actionError, setActionError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  // A reversal is a money-path correction, so it asks WHY before it runs. The reason travels to the
  // engine and is recorded on the reversing entry and the compensating movement.
  const [reversing, setReversing] = useState<RunSummary | null>(null);
  const [reason, setReason] = useState('');
  // The run awaiting the synchronous post confirmation (H04 posts a balanced journal). A post is a
  // consequential money-path write, so the Post buttons open this alertdialog rather than firing.
  const [posting, setPosting] = useState<RunSummary | null>(null);
  // D241 an-ch-private-use: the Privatanteil drawer, offered while its setting is on.
  const [privateUse, setPrivateUse] = useState(false);
  const [privateOpen, setPrivateOpen] = useState(false);
  // A workspace switch resets the surface (D153): the drawer of the old workspace closes.
  useEffect(() => setPrivateOpen(false), [workspaceId]);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    const [listed, cats, ccs, freq, gran, privUse] = await Promise.all([
      client.call('asset_depreciation_run_list', { workspaceId }),
      client.call('asset_category_list', { workspaceId, active: true }),
      client.call('list_cost_centers', { workspaceId }),
      client.call('settings_get', { workspaceId, key: 'assets.run_frequency' }),
      client.call('settings_get', { workspaceId, key: 'assets.run_granularity' }),
      client.call('settings_get', { workspaceId, key: 'assets.private_use' }),
    ]);
    const pickRows = (body: unknown, key: string) =>
      (Array.isArray((body as Record<string, unknown>)?.[key]) ? ((body as Record<string, unknown>)[key] as Record<string, unknown>[]) : [])
        .filter((r) => r !== null && typeof r === 'object' && typeof r.id === 'string')
        .map((r) => ({ value: String(r.id), label: `${String(r.code ?? '')} ${String(r.name ?? '')}`.trim() }));
    if (!isErr(cats.body)) setCategories(pickRows(cats.body, 'categories'));
    if (!isErr(ccs.body)) setCostCenters(pickRows(ccs.body, 'costCenters'));
    if (!isErr(freq.body)) setFrequency(frequencyOf((freq.body as { setting?: { value?: unknown } }).setting?.value));
    if (!isErr(gran.body) && (gran.body as { setting?: { value?: unknown } }).setting?.value === 'summarised') setGranularity('summarised');
    setPrivateUse(!isErr(privUse.body) && (privUse.body as { setting?: { value?: unknown } }).setting?.value === true);
    if (isErr(listed.body)) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setRuns(parseRuns(listed.body));
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const calculate = useCallback(
    async (unitsByAsset?: Record<string, number>) => {
      if (workspaceId === null || runPeriodValue === null) return;
      setActionError(null);
      setSelected(null);
      setBusy(true);
      const res = await client.call('asset_depreciation_run_create', {
        workspaceId,
        period: runPeriodValue,
        ...(categoryId === '' ? {} : { categoryId }),
        ...(costCenterId === '' ? {} : { costCenterId }),
        postingGranularity: granularity,
        ...(unitsByAsset !== undefined && Object.keys(unitsByAsset).length > 0 ? { unitsByAsset } : {}),
        idempotencyKey: newKey(),
      });
      setBusy(false);
      if (isErr(res.body)) {
        setActionError(res.body);
        setDraft(null);
        setGaps([]);
        return;
      }
      setGaps(parseGaps(res.body));
      const body = res.body as { run?: unknown; lines?: unknown; empty?: unknown; alreadyPostedRunId?: unknown };
      // A run with nothing to charge persists NO header, so `run` is null and there is no id to show.
      // The panel still opens: the reason a period produced nothing is the answer the operator came
      // for, and dropping it here is how a period-end question goes unanswered.
      const parsed = parseRuns({ runs: [body.run] });
      setDraft({
        run: parsed[0] ?? null,
        lines: parseLines(body),
        empty: body.empty === true,
        skipped: parseSkipped(body),
        alreadyPostedRunId: typeof body.alreadyPostedRunId === 'string' ? body.alreadyPostedRunId : null,
      });
      setOpenRun(parsed[0]?.id ?? null);
      await load();
    },
    [client, workspaceId, runPeriodValue, categoryId, costCenterId, granularity, load],
  );

  /** Recalculate the period with the production figures just typed. Only whole, non-negative numbers
   * are sent: a blank or half-typed field is left out rather than guessed at. */
  const recalculateWithUnits = useCallback(() => {
    const map: Record<string, number> = {};
    for (const [assetId, raw] of Object.entries(units)) {
      const value = Number(raw.trim());
      if (raw.trim() !== '' && Number.isInteger(value) && value >= 0) map[assetId] = value;
    }
    void calculate(map);
  }, [units, calculate]);

  /** The assets a calculation reported as missing their production figure. */
  const needUnits = useMemo(
    () => draft?.skipped.filter((s) => s.reason === 'missing_production_data') ?? [],
    [draft],
  );

  const post = useCallback(
    async (runId: string) => {
      if (workspaceId === null) return;
      setActionError(null);
      setBusy(true);
      const res = await client.call('asset_depreciation_run_post', { workspaceId, runId, idempotencyKey: newKey() });
      setBusy(false);
      if (isErr(res.body)) {
        setActionError(res.body);
        return;
      }
      setDraft(null);
      setSelected(null);
      setPosting(null);
      await load();
    },
    [client, workspaceId, load],
  );

  const reverse = useCallback(
    async (runId: string, why: string) => {
      if (workspaceId === null) return;
      setActionError(null);
      setBusy(true);
      const trimmed = why.trim();
      const res = await client.call('asset_depreciation_run_reverse', {
        workspaceId,
        runId,
        ...(trimmed.length > 0 ? { reason: trimmed } : {}),
        idempotencyKey: newKey(),
      });
      setBusy(false);
      if (isErr(res.body)) {
        setActionError(res.body);
        return;
      }
      setReversing(null);
      setReason('');
      setSelected(null);
      await load();
    },
    [client, workspaceId, load],
  );

  const openDetail = useCallback(
    async (runId: string): Promise<boolean | null> => {
      if (workspaceId === null) return null;
      setActionError(null);
      const res = await client.call('asset_depreciation_run_get', { workspaceId, runId });
      if (isErr(res.body)) {
        setActionError(res.body);
        return null;
      }
      const body = res.body as { run?: unknown; lines?: unknown; stale?: unknown; staleAssetIds?: unknown };
      const parsed = parseRuns({ runs: [body.run] });
      const staleAssetIds =
        body.stale === true && Array.isArray(body.staleAssetIds) ? body.staleAssetIds.filter((x): x is string => typeof x === 'string') : [];
      if (parsed[0]) setSelected({ run: parsed[0], lines: parseLines(body), staleAssetIds });
      return staleAssetIds.length > 0;
    },
    [client, workspaceId],
  );

  // Critic round 1 (3): Verbuchen from a row's menu reads the run first, through the same asset_depreciation_run_get
  // the opened run reads, so the menu never offers a post the engine would refuse as stale. A fresh draft opens the
  // confirm; a stale one opens below its row with the stale mark and its reason instead.
  const postFromMenu = useCallback(
    async (r: RunSummary) => {
      const stale = await openDetail(r.id);
      if (stale === null) return;
      if (stale) setOpenRun(r.id);
      else setPosting(r);
    },
    [openDetail],
  );

  const periodLabel = (p: string): string => {
    if (PERIOD_RE.test(p)) return cal.month(p);
    const q = /^(\d{4})-Q([1-4])$/.exec(p);
    if (q !== null) return t('assets.depreciationRun.quarterLabel', { q: q[2] ?? '', year: q[1] ?? '' });
    return p;
  };

  // K-22: a run's state is the shared Status word (glyph plus word), never a bespoke pill.
  const badge = (status: string) => (
    <Status
      kind={status === 'posted' ? 'success' : status === 'reversed' ? 'inactive' : 'neutral'}
      label={t(`assets.depreciationRun.status.${status}`)}
    />
  );

  // Every figure renders VERBATIM from the engine's run/line read models (asset_depreciation_run_*);
  // nothing (amount, accumulated, NBV, total) is recomputed in the UI, that math is the engine's.
  // The footer total is the run header's totalAmountRappen, not a client-side reduce over the lines:
  // the engine sets that header field to the exact sum of the line amounts, so the value is identical
  // and no money is summed in the browser (money-path invariant: no client-side reduce/sum over money).
  const draftColumns: DataTableColumn<RunLine>[] = [
    { key: 'asset', header: t('assets.depreciationRun.col.asset'), fill: true, render: (l) => <span className="fa-code">{l.assetNumber ?? l.assetId}</span> },
    { key: 'amount', header: t('assets.depreciationRun.col.amount'), numeric: true, render: (l) => money(l.amountRappen) },
    { key: 'accumBefore', header: t('assets.depreciationRun.col.accumBefore'), numeric: true, render: (l) => money(l.accumulatedBeforeRappen) },
    { key: 'accumAfter', header: t('assets.depreciationRun.col.accumAfter'), numeric: true, render: (l) => money(l.accumulatedAfterRappen) },
    { key: 'nbvAfter', header: t('assets.depreciationRun.col.nbvAfter'), numeric: true, render: (l) => money(l.nbvAfterRappen) },
    { key: 'units', header: t('assets.depreciationRun.col.units'), numeric: true, render: (l) => (l.unitsProduced === null ? '' : l.unitsProduced) },
    { key: 'final', header: t('assets.depreciationRun.col.final'), render: (l) => (l.isFinal ? t('assets.depreciationRun.yes') : '') },
  ];
  // D241 (an-run-yearly): a quarter or a year names each line's months.
  if (draft?.lines.some((l) => l.months !== null && l.months > 1) === true) {
    draftColumns.splice(1, 0, {
      key: 'months',
      header: t('assets.depreciationRun.col.months'),
      numeric: true,
      render: (l) => (l.months === null ? '' : l.fromPeriod === null ? String(l.months) : t('assets.depreciationRun.monthsFrom', { n: String(l.months), from: periodLabel(l.fromPeriod) })),
    });
  }

  const skippedColumns: DataTableColumn<SkippedAsset>[] = [
    { key: 'asset', header: t('assets.depreciationRun.col.asset'), render: (s) => <span className="fa-code">{s.assetNumber || s.assetId}</span> },
    // The reason key is assembled from engine data, so tStrict: an untranslated reason must be loud
    // in dev, never a dot-path leaking into the table.
    { key: 'reason', header: t('assets.depreciationRun.col.reason'), fill: true, render: (s) => tStrict(`assets.depreciationRun.skipped.reason.${s.reason}`) },
    {
      key: 'units',
      header: t('assets.depreciationRun.col.units'),
      numeric: true,
      render: (s) =>
        s.reason === 'missing_production_data' ? (
          <input className="field"
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            aria-label={`${t('assets.depreciationRun.unitsFor')} ${s.assetNumber || s.assetId}`}
            value={units[s.assetId] ?? ''}
            onChange={(e) => setUnits((prev) => ({ ...prev, [s.assetId]: e.target.value }))}
          />
        ) : (
          ''
        ),
    },
  ];

  const historyColumns: DataTableColumn<RunSummary>[] = [
    { key: 'period', header: t('assets.depreciationRun.col.period'), rowHeader: true, fill: true, render: (r) => periodLabel(r.period) },
    { key: 'status', header: t('assets.depreciationRun.col.status'), render: (r) => badge(r.status) },
    { key: 'assetCount', header: t('assets.depreciationRun.col.assetCount'), numeric: true, render: (r) => r.assetCount },
    { key: 'total', header: t('assets.depreciationRun.col.total'), numeric: true, render: (r) => money(r.totalAmountRappen) },
  ];

  // K-21: the row opens the run's detail; posting and reversing sit behind the one quiet overflow,
  // the reversal last in the danger variant. Both still ask first (the confirm and the reason prompt).
  const runActions = (r: RunSummary): OverflowMenuItem[] => {
    const items: OverflowMenuItem[] = [];
    if (r.status === 'draft') {
      items.push({ key: 'post', label: t('assets.depreciationRun.post'), onSelect: () => void postFromMenu(r), disabled: !canPost || busy || staleOf(r) !== null });
    }
    if (r.status === 'posted') {
      items.push({
        key: 'reverse',
        label: t('assets.depreciationRun.reverse'),
        onSelect: () => {
          setActionError(null);
          setReason('');
          setReversing(r);
        },
        disabled: !canPost || busy,
        danger: true,
      });
    }
    return items;
  };

  // The stale reason of a run opened from the history, or null: the numbers of the assets the engine named.
  const staleOf = (r: RunSummary): string | null => {
    if (selected === null || selected.run.id !== r.id || selected.staleAssetIds.length === 0) return null;
    const numbers = selected.staleAssetIds.map((id) => selected.lines.find((l) => l.assetId === id)?.assetNumber ?? id);
    return t('assets.depreciationRun.stale.reason', { assets: numbers.join(', ') });
  };

  const detailColumns: DataTableColumn<RunLine>[] = [
    { key: 'asset', header: t('assets.depreciationRun.col.asset'), fill: true, render: (l) => <span className="fa-code">{l.assetNumber ?? l.assetId}</span> },
    { key: 'amount', header: t('assets.depreciationRun.col.amount'), numeric: true, render: (l) => money(l.amountRappen) },
    { key: 'accumAfter', header: t('assets.depreciationRun.col.accumAfter'), numeric: true, render: (l) => money(l.accumulatedAfterRappen) },
    { key: 'nbvAfter', header: t('assets.depreciationRun.col.nbvAfter'), numeric: true, render: (l) => money(l.nbvAfterRappen) },
  ];

  // Pick A: a calculated run is reviewed below its own row (the lines, the gaps, the skipped assets and Buchen); a
  // period with nothing to charge has no row, so its answer stands above the history.
  // A run with nothing to charge has no row; neither has a draft the history has not listed yet.
  const draftInList = draft !== null && draft.run !== null && runs.some((r) => r.id === draft.run?.id);
  const reviewNode =
    draft === null ? null : (
      <>
        {gaps.length > 0 && (
          <div role="alert" className="fa-locked-note" aria-label={t('assets.depreciationRun.gaps.title')}>
            <strong>{t('assets.depreciationRun.gaps.title')}</strong>
            <ul className="fa-gap-list">
              {gaps.map((g) => (
                <li key={g.assetId}>
                  <span className="fa-code">{g.assetNumber || g.assetId}</span> {g.months.map((m) => periodLabel(m)).join(', ')}
                </li>
              ))}
            </ul>
          </div>
        )}
        {draft.empty || draft.run === null || draft.lines.length === 0 ? (
          <p className="fa-hint">
            {draft.alreadyPostedRunId === null
              ? t('assets.depreciationRun.emptyDraft')
              : t('assets.depreciationRun.alreadyPosted')}
          </p>
        ) : (
          <>
            {/* Round 3 (23): Buchen leads the opened run, beside the engine's total, so it is on screen however many
                lines follow. */}
            <div className="fa-run-post">
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => draft.run !== null && setPosting(draft.run)}
                disabled={!canPost || busy || draft.run === null}
              >
                {t('assets.depreciationRun.post')}
              </button>
            </div>
            <DataTable
              columns={draftColumns}
              rows={draft.lines}
              rowKey={(l) => l.id}
              footer={[
                { key: 'asset', content: <strong>{t('assets.depreciationRun.total')}</strong> },
                { key: 'amount', content: <strong>{money(draft.run.totalAmountRappen)}</strong> },
              ]}
            />
          </>
        )}

        {draft.skipped.length > 0 && (
          <>
            <h3 className="fa-drawer-subtitle">{t('assets.depreciationRun.skipped.title')}</h3>
            <DataTable
              columns={skippedColumns}
              rows={draft.skipped}
              rowKey={(s) => s.assetId}
            />
            {needUnits.length > 0 && (
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => recalculateWithUnits()}
                disabled={!canPost || busy}
              >
                {t('assets.depreciationRun.recalculateWithUnits')}
              </button>
            )}
          </>
        )}
      </>
    );

  if (workspaceId === null) return <NoWorkspaceState body={t('assets.depreciationRun.noWorkspace')} />;

  return (
    <div className="fa">
      <SurfaceHeader
        title={t('assets.depreciationRun.title')}
        settingsHref={ASSET_SETTINGS_HREF}
        settingsContext={t('assets.settings.context')}
        count={runs.length}
        help={<SurfaceHelp surface="FixedAssets" />}
        {...(privateUse
          ? {
              actions: (
                <button type="button" className="btn btn--secondary" onClick={() => setPrivateOpen(true)}>
                  {t('assets.privateShare.open')}
                </button>
              ),
            }
          : {})}
      />
      {privateOpen && <PrivateShareDrawer key={workspaceId} workspaceId={workspaceId} canPost={canPost} onClose={() => setPrivateOpen(false)} />}

      {failed && <ErrorBanner message={t('assets.depreciationRun.error.transport')} onRetry={() => void load()} />}
      {actionError && <ErrorBanner error={actionError} />}

      <section className="fa-filters fa-run-controls" aria-label={t('assets.depreciationRun.new')}>
        <Segmented
          label={t('assets.depreciationRun.frequency')}
          value={frequency}
          onChange={setFrequency}
          options={RUN_FREQUENCIES.map((f) => ({ value: f, label: t(`assets.depreciationRun.frequencyOf.${f}`) }))}
        />
        {frequency === 'month' ? (
          <Field label={t('assets.depreciationRun.period')} size="date">
            <MonthField value={period} onChange={(v) => setPeriod(v)} ariaLabel={t('assets.depreciationRun.period')} />
          </Field>
        ) : (
          <Field label={t('assets.depreciationRun.year')} id="fa-run-year" size="code">
            <input className="field" id="fa-run-year" type="number" min={1900} max={2999} value={year} onChange={(e) => setYear(e.target.value)} />
          </Field>
        )}
        {frequency === 'quarter' && (
          <Field label={t('assets.depreciationRun.quarter')} id="fa-run-quarter" size="code">
            <Select
              id="fa-run-quarter"
              value={quarter}
              onChange={setQuarter}
              options={['1', '2', '3', '4'].map((q) => ({ value: q, label: `Q${q}` }))}
              ariaLabel={t('assets.depreciationRun.quarter')}
            />
          </Field>
        )}
        <Field label={t('assets.depreciationRun.category')} id="fa-run-cat" size="amount">
          <Select
            id="fa-run-cat"
            value={categoryId}
            onChange={setCategoryId}
            options={[{ value: '', label: t('assets.depreciationRun.allCategories') }, ...categories]}
            ariaLabel={t('assets.depreciationRun.category')}
          />
        </Field>
        <Field label={t('assets.depreciationRun.costCenter')} id="fa-run-cc" size="amount">
          <Select
            id="fa-run-cc"
            value={costCenterId}
            onChange={setCostCenterId}
            options={[{ value: '', label: t('assets.depreciationRun.allCostCenters') }, ...costCenters]}
            ariaLabel={t('assets.depreciationRun.costCenter')}
          />
        </Field>
        <Segmented
          label={t('assets.depreciationRun.granularity')}
          value={granularity}
          onChange={setGranularity}
          options={[
            { value: 'detailed', label: t('assets.depreciationRun.granularityOf.detailed') },
            { value: 'summarised', label: t('assets.depreciationRun.granularityOf.summarised') },
          ]}
        />
        <button
          type="button"
          className="btn btn--secondary"
          onClick={() => void calculate()}
          disabled={!canPost || busy || runPeriodValue === null}
        >
          {t('assets.depreciationRun.calculate')}
        </button>
      </section>

      {draft !== null && !draftInList && (
        <section className="fa-summary" aria-label={t('assets.depreciationRun.review')}>
          <h2 className="fa-drawer-subtitle">
            {t('assets.depreciationRun.review')} {periodLabel(draft.run?.period ?? runPeriodValue ?? period)} {draft.run !== null && badge(draft.run.status)}
          </h2>
          {reviewNode}
        </section>
      )}

      <h2 className="fa-drawer-subtitle">{t('assets.depreciationRun.history')}</h2>
      <DataTable
        columns={historyColumns}
        rows={runs}
        rowKey={(r) => r.id}
        loading={loading}
        expand={{
          render: (r) =>
            draftInList && draft?.run?.id === r.id ? (
              <div className="fa-part-stack">{reviewNode}</div>
            ) : selected !== null && selected.run.id === r.id ? (
              <div className="fa-part-stack">
                {/* Round 3 (23): a draft opened from the history leads with Buchen too, above its lines. */}
                {r.status === 'draft' && (
                  <div className="fa-run-post">
                    <button
                      type="button"
                      className="btn btn--primary"
                      onClick={() => setPosting(r)}
                      disabled={!canPost || busy || staleOf(r) !== null}
                      title={staleOf(r) ?? undefined}
                      aria-describedby={staleOf(r) !== null ? `fa-run-stale-${r.id}` : undefined}
                    >
                      {t('assets.depreciationRun.post')}
                    </button>
                    {staleOf(r) !== null && (
                      <span id={`fa-run-stale-${r.id}`} title={staleOf(r) ?? undefined}>
                        <Status kind="warn" label={t('assets.depreciationRun.stale.mark')} />
                        <span className="visually-hidden">{staleOf(r)}</span>
                      </span>
                    )}
                  </div>
                )}
                <DataTable columns={detailColumns} rows={selected.lines} rowKey={(l) => l.id} caption={t('assets.depreciationRun.detail')} />
              </div>
            ) : (
              <Skeleton rows={2} />
            ),
          label: (r) => t('assets.depreciationRun.rowOpen', { period: periodLabel(r.period) }),
          openKey: openRun,
          onOpenChange: (id) => {
            setOpenRun(id);
            if (id !== null && draft?.run?.id !== id) void openDetail(id);
          },
        }}
        rowActions={runActions}
        rowActionsLabel={(r) => t('assets.depreciationRun.rowActionsFor', { period: periodLabel(r.period) })}
        emptyState={
          <EmptyState
            title={t('assets.depreciationRun.empty.title')}
            hint={t('assets.depreciationRun.empty.hint')}
            action={canPost && runPeriodValue !== null ? { label: t('assets.depreciationRun.calculate'), onClick: () => void calculate() } : undefined}
          />
        }
      />


      {/* H04 posts a balanced GL journal, a consequential money-path write, so the Post buttons open
          this alertdialog rather than firing. A stray scrim click cannot answer it (Modal). */}
      <Modal
        open={posting !== null}
        role={ALERT_DIALOG}
        onClose={() => setPosting(null)}
        title={t('assets.depreciationRun.postConfirmTitle')}
        closeLabel={t('assets.common.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setPosting(null)} disabled={busy}>
              {t('assets.depreciationRun.postCancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => posting !== null && void post(posting.id)}
              disabled={!canPost || busy}
            >
              {t('assets.depreciationRun.postConfirm')}
            </button>
          </>
        }
      >
        {gaps.length > 0 && posting !== null && posting.id === draft?.run?.id && <p role="status">{t('assets.depreciationRun.gaps.confirm', { n: String(gaps.length) })}</p>}
        {posting !== null && (
          <p>
            {t('assets.depreciationRun.postConfirmBody', {
              count: String(posting.assetCount),
              total: (posting.totalAmountRappen / 100).toFixed(2),
            })}
          </p>
        )}
        {/* C4: the shared consequence sentence for the post verb. It renders nothing today, the verb
            carries no dial capability in command-source (NEEDS-ENGINE-DATA); dialing it lights this up. */}
        <ConsequenceLine verb={POST_VERB} />
      </Modal>

      {/* A reversal is a money-path correction, so it asks WHY first, in an alertdialog. */}
      <Modal
        open={reversing !== null}
        role={ALERT_DIALOG}
        onClose={() => {
          setReversing(null);
          setReason('');
        }}
        title={reversing === null ? '' : `${t('assets.depreciationRun.reverseTitle')} ${periodLabel(reversing.period)}`}
        closeLabel={t('assets.common.close')}
        footer={
          <>
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => {
                setReversing(null);
                setReason('');
              }}
              disabled={busy}
            >
              {t('assets.depreciationRun.reverseCancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => reversing !== null && void reverse(reversing.id, reason)}
              disabled={!canPost || busy}
            >
              {t('assets.depreciationRun.reverseConfirm')}
            </button>
          </>
        }
      >
        <p className="fa-hint">{t('assets.depreciationRun.reverseHint')}</p>
        <Field label={t('assets.depreciationRun.reverseReason')} id="fa-adrun-reverse-reason">
          <input className="field"
            id="fa-adrun-reverse-reason"
            type="text"
            aria-label={t('assets.depreciationRun.reverseReason')}
            value={reason}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>
      </Modal>
    </div>
  );
}

export default AssetDepreciationRuns;
