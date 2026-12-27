/**
 * H04, «Anlagen», view Läufe (`/depreciation-runs`): every depreciation run, the way back of a booked one, and a draft
 * that waits (a prepared run, or one an agent calculated). Calculating and booking a new run happens in the register
 * (assets-3, `AssetRun.tsx`): «Abschreiben» there and here opens it.
 *
 * Every figure is the engine's. A draft whose assets another run has booked since is marked and cannot be posted (the
 * engine refuses it too); a booked run is never changed, it is reversed. `?run=<id>` opens that run.
 *
 * D241 an-ch-private-use: while `assets.private_use` is on, the header opens the Privatanteil of the business vehicles
 * (`AssetPrivateShare.tsx`), the same period act as a run: preview, book once, reverse.
 *
 * Every write carries a fresh idempotency key, so a double click never double-posts (the engine is the real guard).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { entryHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, Skeleton, isRightRefusal } from '../../components/states';
import { Field } from '../../components/Field';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';
import { Modal } from '../../components/Modal';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { LockGlyph } from '../../components/states/glyphs';
import './FixedAssets.css';
import { ASSET_SETTINGS_HREF } from './assetSettings';
import { PrivateShareDrawer } from './AssetPrivateShare';
import { AnlagenMenu, AnlagenSwitch, AssetsRefused, runHref } from './AnlagenPage';
import { usePhone } from './usePhone';
import { lastMonthOf, useRunPeriodLabel } from './runPeriod';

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
/** The figure alone, in a list whose every row is in the book's own currency. */
const figure = (rappen: number): string => money(rappen).slice('CHF '.length);
interface RunSummary {
  id: string;
  period: string;
  status: string;
  totalAmountRappen: number;
  assetCount: number;
  postedAt: string | null;
  journalEntryId: string | null;
  /** US-H04.18: the text the run was booked with; null for a draft. */
  description: string | null;
  /** A draft the engine would refuse: its assets moved since it was calculated. */
  stale: boolean;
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
      description: typeof r.description === 'string' ? r.description : null,
      stale: r.stale === true,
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

/** A run stands where its period ends. A business year over two calendar years («2026/27») is taken to end in June: the list does not say. */
const placeOf = (period: string): number | null => Number(lastMonthOf(period, period.includes('/') ? '07-01' : '01-01').replace('-', '')) || null;

const runKey = (r: RunSummary): string => r.id;
const lineKey = (l: RunLine): string => l.id;

/** The lines of one booked or drafted run, below its row. */
function RunLines({ lines, draft }: { lines: readonly RunLine[]; draft: boolean }) {
  const t = useT();
  const columns = useMemo<TableColumn<RunLine>[]>(() => {
    const amount = (key: 'amount' | 'accumAfter' | 'nbvAfter', read: (l: RunLine) => number): TableColumn<RunLine> => ({
      key,
      header: t(`assets.depreciationRun.col.${key}`),
      kind: 'amount',
      value: (l) => ({ minor: read(l), currency: 'CHF' }),
      render: (l) => figure(read(l)),
    });
    return [
      { key: 'asset', header: t('assets.depreciationRun.col.asset'), name: true, fill: true, value: (l) => l.assetNumber ?? l.assetId, render: (l) => <span className="fa-code">{l.assetNumber ?? l.assetId}</span> },
      amount('amount', (l) => l.amountRappen),
      amount('accumAfter', (l) => l.accumulatedAfterRappen),
      amount('nbvAfter', (l) => l.nbvAfterRappen),
    ];
  }, [t]);
  // «Verbuchen» posts every line of a draft, so none may be out of sight.
  const list = useTableList<RunLine>({ id: 'asset-run-lines', name: t('assets.depreciationRun.detail'), columns, rows: lines, rowKey: lineKey, loads: 'all', filterable: !draft });
  return <DataTable list={list} caption={t('assets.depreciationRun.detail')} />;
}

export function AssetDepreciationRuns() {
  const t = useT();
  const navigate = useNavigate();
  const [params, setParams] = usePageParams();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canPost = can(CAP.post);
  const canCancel = canPost && can(CAP.cancelBookings);

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<Err | null>(null);

  // Money finding b: `staleAssetIds` are the engine's (asset_depreciation_run_get): a draft line whose asset was
  // disposed or archived since the draft was calculated. The post would refuse it, so Verbuchen is off.
  const [selected, setSelected] = useState<{ run: RunSummary; lines: RunLine[]; staleAssetIds: string[] } | null>(null);
  // UI pass 25.11.2026 (pick A): the run whose lines open below its own row.
  const openRun = params.get('run');
  const setOpenRun = useCallback(
    (id: string | null) => {
      setParams(
        (cur) => {
          const next = new URLSearchParams(cur);
          if (id === null) next.delete('run');
          else next.set('run', id);
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );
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
    setFailed(null);
    const [listed, privUse] = await Promise.all([
      client.call('asset_depreciation_run_list', { workspaceId }),
      client.call('settings_get', { workspaceId, key: 'assets.private_use' }),
    ]);
    setPrivateUse(!isErr(privUse.body) && (privUse.body as { setting?: { value?: unknown } }).setting?.value === true);
    if (isErr(listed.body)) {
      setFailed(listed.body);
      setLoading(false);
      return;
    }
    setRuns(parseRuns(listed.body));
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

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

  // A run opened by its address (a Pendenz, the toast after booking) reads its lines like one opened by hand.
  const openRead = selected?.run.id ?? null;
  useEffect(() => {
    if (openRun !== null && openRun !== openRead) void openDetail(openRun);
    // `openRead` is left out on purpose: a closed or re-read run must not start a second read of the same one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRun, openDetail]);

  const periodLabel = useRunPeriodLabel();
  const phone = usePhone();

  // K-22: a run's state is the shared Status word (glyph plus word), never a bespoke pill.
  const badge = (status: string) => (
    <Status
      kind={status === 'posted' ? 'success' : status === 'reversed' ? 'inactive' : 'neutral'}
      label={t(`assets.depreciationRun.status.${status}`)}
    />
  );

  // Every figure renders VERBATIM from the engine's run and line read models; no money is summed in the browser.
  // A booked run with the usual text is the usual case: the list names a state or a text only where it says more.
  const usual = (r: RunSummary): boolean => r.status === 'posted' && !r.stale;
  const ownText = (r: RunSummary): string | null => (r.description === null || r.description === `Abschreibung ${r.period}` ? null : r.description);
  const anyText = runs.some((r) => ownText(r) !== null);
  const anyStatus = runs.some((r) => !usual(r));
  const historyColumns = useMemo<TableColumn<RunSummary>[]>(
    () => [
    { key: 'period', header: t('assets.depreciationRun.col.period'), name: true, value: (r) => periodLabel(r.period), order: (r) => placeOf(r.period) },
    ...(anyText ? [{ key: 'text', header: t('assets.run.text'), fill: true, value: ownText, render: (r: RunSummary) => <span title={ownText(r) ?? undefined}>{ownText(r) ?? ''}</span> }] : []),
    ...(anyStatus
      ? [{
          key: 'status',
          header: t('assets.depreciationRun.col.status'),
          kind: 'status' as const,
          value: (r: RunSummary) => t(`assets.depreciationRun.status.${r.status}`),
          render: (r: RunSummary) => (r.stale ? <Status kind="warn" label={t('assets.depreciationRun.stale.mark')} /> : usual(r) ? null : badge(r.status)),
        }]
      : []),
    { key: 'total', header: t('assets.depreciationRun.col.total'), kind: 'amount', value: (r) => ({ minor: r.totalAmountRappen, currency: 'CHF' }), render: (r) => figure(r.totalAmountRappen) },
  ],
    [t, periodLabel, anyText, anyStatus]
  );
  const list = useTableList<RunSummary>({ id: 'assets.runs', headId: `assets.runs.${workspaceId ?? ''}`, columns: historyColumns, rows: runs, rowKey: runKey, loads: 'all' });

  // K-21: the row opens the run's detail; posting and reversing sit behind the one quiet overflow,
  // the reversal last in the danger variant. Both still ask first (the confirm and the reason prompt).
  const runActions = (r: RunSummary): OverflowMenuItem[] => {
    const items: OverflowMenuItem[] = [];
    if (r.status === 'draft') {
      items.push({ key: 'post', label: t('assets.depreciationRun.post'), onSelect: () => void postFromMenu(r), disabled: !canPost || busy || r.stale || staleOf(r) !== null });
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
        disabled: !canCancel || busy,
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

  if (workspaceId === null) return <NoWorkspaceState body={t('assets.depreciationRun.noWorkspace')} />;

  if (failed !== null && isRightRefusal(failed)) return <AssetsRefused title={t('assets.page.title')} aside={<AnlagenSwitch view="runs" />} actions={<AnlagenMenu />} error={failed} />;

  return (
    <div className="fa">
      <SurfaceHeader
        title={t('assets.page.title')}
        titleAside={<AnlagenSwitch view="runs" />}
        help={<SurfaceHelp surface="FixedAssets" />}
        {...(loading || failed !== null ? {} : list.count)}
        actions={
          <>
            <TableGear allHref={ASSET_SETTINGS_HREF} />
            <AnlagenMenu />
            {privateUse && (
              <button type="button" className="btn btn--secondary" onClick={() => setPrivateOpen(true)}>
                {t('assets.privateShare.open')}
              </button>
            )}
            <button type="button" className="btn btn--secondary" onClick={() => navigate(runHref())} disabled={!canPost} title={canPost ? undefined : t('assets.run.noRight')}>
              {!canPost && <LockGlyph size={16} />}
              {t('assets.run.open')}
            </button>
          </>
        }
      />
      {privateOpen && <PrivateShareDrawer key={workspaceId} workspaceId={workspaceId} canPost={canPost} canCancel={canCancel} onClose={() => setPrivateOpen(false)} />}

      {failed !== null && <ErrorBanner context="read" error={failed} message={t('assets.depreciationRun.error.transport')} onRetry={() => void load()} />}
      {actionError && <ErrorBanner error={actionError} />}

      {/* Two columns stand side by side, not at the two ends of the page. */}
      <div className={anyText ? 'fa-card' : 'fa-card fa-runs-short'}>
      <DataTable
        list={list}
        caption={t('assets.page.view.runs')}
        loading={loading}
        expand={{
          render: (r) =>
            selected !== null && selected.run.id === r.id ? (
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
                <RunLines lines={selected.lines} draft={r.status === 'draft'} />
                {r.journalEntryId !== null && (
                  <Link className="fa-ref" to={entryHref(r.journalEntryId)}>
                    {t('assets.ledger.openEntry')}
                  </Link>
                )}
                {phone &&
                  runActions(r)
                    .filter((m) => m.key === 'reverse')
                    .map((m) => (
                      <button key={m.key} type="button" className="btn btn--secondary btn--sm" onClick={m.onSelect} disabled={m.disabled}>
                        {m.label}
                      </button>
                    ))}
              </div>
            ) : (
              <Skeleton rows={2} />
            ),
          label: (r) => t('assets.depreciationRun.rowOpen', { period: periodLabel(r.period) }),
          openKey: openRun,
          onOpenChange: (id) => {
            setOpenRun(id);
          },
        }}
        // A phone reverses a run from its opened row: a second line per run would double the list.
        {...(phone ? {} : { rowActions: runActions, rowActionsLabel: (r: RunSummary) => t('assets.depreciationRun.rowActionsFor', { period: periodLabel(r.period) }) })}
        emptyState={
          <EmptyState
            title={t('assets.depreciationRun.empty.title')}
            hint={t('assets.depreciationRun.empty.hint')}
            action={canPost ? { label: t('assets.run.open'), onClick: () => navigate(runHref()) } : undefined}
          />
        }
      />
      </div>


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
              disabled={!canCancel || busy}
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
