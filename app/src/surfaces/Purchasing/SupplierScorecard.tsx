/**
 * I05, the Suppliers -> Scorecard tab of Einkauf (`/purchasing`).
 *
 * A PURE READ surface over the five `supplier_*` verbs: a period selector, a supplier picker, the
 * overall score badge with a traffic light, one card per core metric (each a glyph AND a label, never
 * colour alone, spec §6 / brand DESIGN.md), the top contributing exceptions with their document ids,
 * a ranked peer leaderboard, and the open threshold alerts. Nothing here writes: the tab issues only
 * the read verbs, and the engine recomputes every number from the live I02 receipts and D02 matches.
 *
 * THE PERMISSION GATE IS THE ENGINE'S (the standing Studio rule): this tab renders under the same
 * `read_master_data` the rest of Einkauf reads with, so a member who reached the surface may read the
 * scorecard too. A denied read degrades to the surface's own PermissionDenied, handled by the parent.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { EmptyState, ErrorBanner, Skeleton } from '../../components/states';
import { Select } from '../../components/Select';
import { SizedBox, SizedBoxes } from '../../components/SizedBoxes';
import { Status, type StatusKind } from '../../components/Status';
import { DataTable } from '../../components/DataTable';
import { cut, useTableList, type TableColumn } from '../../components/TableList';
import { IconButton } from '../../components/IconButton';

/** The metric vocabulary the engine admits (mirrors PERFORMANCE_METRICS), overall first for the badge. */
const METRIC_ORDER = [
  'otif_pct',
  'on_time_pct',
  'in_full_pct',
  'avg_delay_days',
  'qty_variance_pct',
  'price_variance_pct',
  'match_override_rate',
  'rejection_rate',
] as const;

/** Glyph per traffic light: never colour alone (WCAG 2.2, brand law). */
/** A metric's traffic light as the one `Status` word (K-22): the glyph and the word, never colour alone. */
const LIGHT_KIND: Record<string, StatusKind> = { green: 'success', amber: 'warn', red: 'danger', none: 'neutral' };

interface MetricView {
  id: string;
  value: number | null;
  unit: 'pct' | 'days' | 'score';
  normalised: number | null;
  status: 'green' | 'amber' | 'red' | 'none';
  weight: number | null;
}

interface ScorecardException {
  kind: string;
  receiptNumber?: string;
  poId?: string;
  matchId?: string;
  detail: Record<string, number | string>;
}

interface Scorecard {
  supplier: { id: string; name: string };
  period: { from: string; to: string; windowDays: number };
  counts: { receipts: number; lines: number; matches: number };
  empty: boolean;
  metrics: MetricView[];
  overallScore: number | null;
  activityCount: number;
  previous: { from: string; to: string; overallScore: number | null };
  trendDelta: number | null;
  exceptions: ScorecardException[];
}

interface RankRow {
  supplierId: string;
  name: string;
  score: number | null;
  metricValue: number | null;
  activityCount: number;
  previousDelta: number | null;
}

interface Alert {
  supplierId: string;
  name: string;
  metric: string;
  value: number;
  threshold: number;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

const WINDOWS = [30, 90, 365] as const;
/** The most the ranking verb answers. */
const RANK_MOST = 500;

interface Props {
  contacts: Map<string, string>;
  /** D236 ek-perf-contact: a contact page names its supplier; the picker and the peer lists are left out. */
  fixedSupplierId?: string;
}

export function SupplierScorecard({ contacts, fixedSupplierId }: Props) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();

  const [windowDays, setWindowDays] = useState<number>(90);
  const [supplierId, setSupplierId] = useState(fixedSupplierId ?? '');
  const [openMetric, setOpenMetric] = useState<string | null>(null);
  const fixed = fixedSupplierId !== undefined;
  const [scorecard, setScorecard] = useState<Scorecard | null>(null);
  const [ranking, setRanking] = useState<RankRow[]>([]);
  /** Every supplier the engine ranked, also the ones beyond what it sends. */
  const [ranked, setRanked] = useState(0);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const suppliers = useMemo(() => [...contacts.entries()], [contacts]);

  const loadOverview = useCallback(async () => {
    if (workspaceId === null || fixed) return;
    setLoading(true);
    setFailed(false);
    const [answer, alerted] = await Promise.all([
      client.call('supplier_performance_rank', { workspaceId, metric: 'overall_score', windowDays, minActivity: 1, limit: RANK_MOST }),
      client.call('supplier_performance_alerts', { workspaceId, windowDays }),
    ]);
    if (isErr(answer.body)) setFailed(true);
    else {
      const b = answer.body as { rows?: unknown; total?: unknown };
      const list = asArray<RankRow>(b.rows);
      setRanking(list);
      setRanked(typeof b.total === 'number' ? b.total : list.length);
    }
    if (!isErr(alerted.body)) setAlerts(asArray<Alert>((alerted.body as { alerts?: unknown }).alerts));
    setLoading(false);
  }, [client, workspaceId, windowDays, fixed]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const loadScorecard = useCallback(
    async (id: string) => {
      if (workspaceId === null || id === '') {
        setScorecard(null);
        return;
      }
      const res = await client.call('supplier_scorecard_get', { workspaceId, supplierId: id, windowDays });
      if (!isErr(res.body)) setScorecard(res.body as unknown as Scorecard);
      else setScorecard(null);
    },
    [client, workspaceId, windowDays],
  );

  useEffect(() => {
    void loadScorecard(supplierId);
  }, [supplierId, loadScorecard]);

  const metricLabel = (id: string) => t(`po.scorecard.metric.${id}`);
  const formatValue = (m: MetricView): string => {
    if (m.value === null) return t('po.scorecard.noData');
    if (m.unit === 'days') return `${m.value} ${t('po.scorecard.unit.days')}`;
    if (m.unit === 'pct') return `${m.value}%`;
    return `${m.value}`;
  };
  const lightLabel = (status: string) => t(`po.scorecard.light.${status}`);

  const rankColumns = useMemo<TableColumn<RankRow>[]>(
    () => [
      {
        key: 'supplier',
        name: true,
        header: t('po.scorecard.rankSupplier'),
        value: (r) => r.name,
        // The row's opener in the text ink at 500, the underline only on hover (K-12).
        render: (r) => (
          <button type="button" className="po-linkish link-inline" aria-current={supplierId === r.supplierId ? 'true' : undefined} onClick={() => setSupplierId(r.supplierId)}>
            {r.name}
          </button>
        ),
      },
      { key: 'score', header: t('po.scorecard.rankScore'), kind: 'number', value: (r) => r.score, render: (r) => (r.score === null ? t('po.scorecard.noData') : r.score) },
      { key: 'activity', header: t('po.scorecard.rankActivity'), kind: 'number', value: (r) => r.activityCount },
      {
        key: 'delta',
        header: t('po.scorecard.rankDelta'),
        kind: 'number',
        value: (r) => r.previousDelta,
        render: (r) => (r.previousDelta === null ? '' : `${r.previousDelta >= 0 ? '▲' : '▼'} ${Math.abs(r.previousDelta)}`),
      },
    ],
    [t, supplierId],
  );
  const rankList = useTableList<RankRow>({
    id: 'supplier-ranking',
    name: t('po.scorecard.leaderboard'),
    columns: rankColumns,
    rows: ranking,
    rowKey: (r) => r.supplierId,
    loads: cut({ truncated: ranking.length < ranked, total: ranked }),
    configurable: !fixed,
  });

  return (
    <section className="po-scorecard" aria-label={t('po.tab.scorecard')}>
      <div className="po-scorecard-controls">
        {!fixed && (
        <div className="po-field">
          <span>{t('po.scorecard.supplier')}</span>
          <Select
            value={supplierId}
            onChange={setSupplierId}
            options={[
              { value: '', label: t('po.scorecard.supplierPick') },
              ...suppliers.map(([id, name]) => ({ value: id, label: name })),
            ]}
            ariaLabel={t('po.scorecard.supplier')}
          />
        </div>
        )}
        <div className="po-field">
          <span>{t('po.scorecard.window')}</span>
          <Select
            value={String(windowDays)}
            onChange={(value) => setWindowDays(Number.parseInt(value, 10))}
            options={WINDOWS.map((w) => ({ value: String(w), label: t(`po.scorecard.windowDays`, { n: w }) }))}
            ariaLabel={t('po.scorecard.window')}
          />
        </div>
      </div>

      {failed && <ErrorBanner context="read" message={t('po.scorecard.error')} onRetry={() => void loadOverview()} />}

      {supplierId !== '' && scorecard !== null && (
        <div className="po-scorecard-card">
          <header className="po-scorecard-head">
            <h3>{scorecard.supplier.name}</h3>
            <div className="po-scorecard-overall" aria-label={t('po.scorecard.metric.overall_score')}>
              <span className="po-scorecard-overall-value">
                {scorecard.overallScore === null ? t('po.scorecard.noData') : scorecard.overallScore}
              </span>
              {scorecard.trendDelta !== null && (
                <span className="po-scorecard-delta">
                  {scorecard.trendDelta >= 0 ? '▲' : '▼'} {Math.abs(scorecard.trendDelta)}
                </span>
              )}
            </div>
          </header>

          {scorecard.empty ? (
            <EmptyState title={t('po.scorecard.emptyWindow')} hint={t('po.scorecard.emptyWindowHint')} action={windowDays < 365 ? { label: t('po.scorecard.windowDays', { n: 365 }), onClick: () => setWindowDays(365) } : { label: t('po.tab.orders'), to: '/purchasing' }} />
          ) : (
            <>
              <SizedBoxes page="supplier_scorecard" boxes={METRIC_ORDER.filter((id) => scorecard.metrics.some((m) => m.id === id)).map((id) => ({ id, own: 1 }))} min={176} gap={8} as="dl" className="po-scorecard-metrics">
                {METRIC_ORDER.map((id) => {
                  const m = scorecard.metrics.find((x) => x.id === id);
                  if (m === undefined) return null;
                  return (
                    <SizedBox key={id} id={id} name={metricLabel(id)} className="po-scorecard-metric" data-status={m.status}>
                      {(corner) => (
                        <>
                          <dt>{metricLabel(id)}</dt>
                          <dd>
                            <span className="po-scorecard-metric-value">{formatValue(m)}</span>
                            <Status kind={LIGHT_KIND[m.status] ?? 'neutral'} label={lightLabel(m.status)} />
                            {/* D236 ek-perf-trend: the metric's trend and derivation, one icon away. */}
                            <IconButton
                              icon="trend"
                              small
                              name={`${t('sup.perf.trend')}: ${metricLabel(id)}`}
                              context={t('sup.perf.explain')}
                              aria-expanded={openMetric === id}
                              onClick={() => setOpenMetric(openMetric === id ? null : id)}
                            />
                            {corner}
                          </dd>
                        </>
                      )}
                    </SizedBox>
                  );
                })}
              </SizedBoxes>

              {openMetric !== null && (
                <MetricDetail
                  supplierId={scorecard.supplier.id}
                  metric={openMetric}
                  windowDays={windowDays}
                  label={metricLabel(openMetric)}
                  onClose={() => setOpenMetric(null)}
                />
              )}

              {scorecard.exceptions.length > 0 && (
                <div className="po-scorecard-exceptions">
                  <h4>{t('po.scorecard.exceptions')}</h4>
                  <ul>
                    {scorecard.exceptions.slice(0, 8).map((e, i) => (
                      <li key={i}>
                        <Status kind="warn" label={t(`po.scorecard.exception.${e.kind}`)} />
                        {typeof e.detail.delayDays === 'number' && ` (${e.detail.delayDays} ${t('po.scorecard.unit.days')})`}
                        {e.receiptNumber !== undefined && ` · ${e.receiptNumber}`}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {!fixed && alerts.length > 0 && (
        <div className="po-scorecard-alerts" role="status">
          <h4>{t('po.scorecard.alertsTitle')}</h4>
          <ul>
            {alerts.map((a, i) => (
              <li key={i}>
                <Status kind="warn" label={`${a.name}: ${metricLabel(a.metric)} ${a.value} <> ${a.threshold}`} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {!fixed && (
      <div className="po-scorecard-rank">
        <h4>{t('po.scorecard.leaderboard')}</h4>
        <DataTable
          list={rankList}
          loading={loading}
          skeletonRows={3}
          rowClassName={(r) => (supplierId === r.supplierId ? 'po-scorecard-rank--active' : undefined)}
          emptyState={<EmptyState title={t('po.scorecard.emptyRank')} action={windowDays < 365 ? { label: t('po.scorecard.windowDays', { n: 365 }), onClick: () => setWindowDays(365) } : { label: t('po.tab.orders'), to: '/purchasing' }} />}
        />
      </div>
      )}
    </section>
  );
}

interface TrendPoint {
  from: string;
  to: string;
  value: number | null;
}

/**
 * D236 ek-perf-trend: one metric's trend over the last six windows (`supplier_performance_trend`, oldest
 * first, a gap stays a gap) and its derivation (`supplier_performance_explain`: the formula and the count
 * of the documents it rests on). Reads only.
 */
function MetricDetail({ supplierId, metric, windowDays, label, onClose }: { supplierId: string; metric: string; windowDays: number; label: string; onClose: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [points, setPoints] = useState<TrendPoint[] | null>(null);
  const [explain, setExplain] = useState<{ formula: string; sources: unknown[] } | null>(null);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void Promise.all([
      client.call('supplier_performance_trend', { workspaceId, supplierId, metric, periods: 6, windowDays }),
      client.call('supplier_performance_explain', { workspaceId, supplierId, metric, windowDays }),
    ]).then(([trend, why]) => {
      if (!live) return;
      setPoints(isErr(trend.body) ? [] : asArray<TrendPoint>((trend.body as { points?: unknown }).points));
      setExplain(isErr(why.body) ? null : { formula: String((why.body as { formula?: unknown }).formula ?? ''), sources: asArray<unknown>((why.body as { sources?: unknown }).sources) });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, supplierId, metric, windowDays]);
  const max = Math.max(1, ...(points ?? []).map((p) => Math.abs(p.value ?? 0)));
  return (
    <div className="po-scorecard-detail" role="region" aria-label={`${label}: ${t('sup.perf.trend')}`}>
      <header className="po-scorecard-detail-head">
        <h4>{label}</h4>
        <IconButton icon="close" small name={t('sup.perf.close')} context={label} onClick={onClose} />
      </header>
      {points === null ? (
        <Skeleton rows={1} height={48} />
      ) : (
        <ol className="po-scorecard-trend" aria-label={t('sup.perf.trend')}>
          {points.map((p) => (
            <li key={p.from} title={`${p.from} - ${p.to}`}>
              <span className="po-scorecard-trend-bar" style={{ blockSize: `${p.value === null ? 0 : Math.round((Math.abs(p.value) / max) * 40) + 2}px` }} />
              <span className="po-scorecard-trend-value">{p.value === null ? t('po.scorecard.noData') : p.value}</span>
            </li>
          ))}
        </ol>
      )}
      {explain !== null && (
        <p className="po-scorecard-explain">
          <span className="t-mono">{explain.formula}</span> · {t('sup.perf.sources', { n: explain.sources.length })}
        </p>
      )}
    </div>
  );
}

export default SupplierScorecard;
