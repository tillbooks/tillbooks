/**
 * UI pass 25.11.2026, area Anlagen, the owner's pick A "Liste mit Zeile": the parts an opened asset shows on its
 * right as steps that read on their own. Plan (the engine's projected schedule, `asset_depreciation_schedule`) and
 * Wartung (the asset's log, `asset_maintenance_log_list`) load here; Bewegungen, Umbuchungen and Abgang carry the
 * register's own state and acts, so the register renders them and passes them in.
 *
 * Every figure renders VERBATIM from the read models: the plan shows each year's closing line of the engine's
 * schedule (accumulated and book value as projected), the maintenance total is the engine's `totalCostRappen`.
 * Nothing is summed in the browser.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { LineChart } from '../../components/charts/LineChart';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Skeleton } from '../../components/states';
import { Status } from '../../components/Status';
import { parseLogs, type MaintenanceLog } from './AssetMaintenance';
import { bookThisMonth } from '../../lib/bookDay';

const money = (rappen: number): string => formatMoney(rappen, 'CHF');
/** A Plan figure: the house format without the code, the currency stands once (STOP 3 round 2, new 1). */
const figure = (rappen: number): string => money(rappen).replace(/^CHF /, '');

/** The parts of an opened asset, in the pick's order. */
export const ASSET_ROW_PARTS = ['plan', 'cc', 'mov', 'trf', 'mnt', 'files', 'disp'] as const;
export type AssetRowPart = (typeof ASSET_ROW_PARTS)[number];

/** The parts a given status offers: Abgang only while the asset is in use, Umbuchungen while it stands. */
export function partsFor(status: string, costCenters = false): AssetRowPart[] {
  return ASSET_ROW_PARTS.filter((p) => {
    // Kostenstellen: only while the company has several cost centres per asset switched on (`assets.cost_center_shares`).
    if (p === 'cc') return costCenters;
    if (p === 'disp') return status === 'active' || status === 'fully_depreciated';
    if (p === 'trf') return status !== 'disposed' && status !== 'archived';
    return true;
  });
}

interface ScheduleLine {
  period: string;
  amountRappen: number;
  projectedAccumRappen: number;
  projectedNbvRappen: number;
  isFinal: boolean;
  /** Never booked; the next run catches it up. */
  skipped?: boolean;
}

/** The current month as `YYYY-MM`, where the projection starts. */
function currentPeriod(): string {
  return bookThisMonth();
}

/** One line per year: the engine's last line of that year (its accumulated and book value), and the final line. */
export function yearEndLines(lines: readonly ScheduleLine[]): ScheduleLine[] {
  const out: ScheduleLine[] = [];
  lines.forEach((l, i) => {
    const next = lines[i + 1];
    if (next === undefined || next.period.slice(0, 4) !== l.period.slice(0, 4) || l.isFinal) out.push(l);
  });
  return out;
}

/** One year of the plan, every figure the engine's own: how many months it charges, the first month's charge, and the
 * year's closing accumulated and book value (its last line). Nothing is summed: the engine gives no yearly charge. */
export interface PlanYear {
  year: string;
  months: number;
  monthlyRappen: number;
  /** What its last month charges: the plan's very last one takes what is left, so it can be more or less than the others. */
  lastRappen: number;
  accumRappen: number;
  nbvRappen: number;
  isFinal: boolean;
  /** How many of its months were never booked. */
  skipped: number;
}

export function planYears(lines: readonly ScheduleLine[]): PlanYear[] {
  const out: PlanYear[] = [];
  for (const l of lines) {
    const year = l.period.slice(0, 4);
    const cur = out[out.length - 1];
    if (cur !== undefined && cur.year === year) {
      cur.months += 1;
      cur.lastRappen = l.amountRappen;
      cur.accumRappen = l.projectedAccumRappen;
      cur.nbvRappen = l.projectedNbvRappen;
      cur.isFinal = l.isFinal;
      if (l.skipped === true) cur.skipped += 1;
    } else {
      out.push({ year, months: 1, monthlyRappen: l.amountRappen, lastRappen: l.amountRappen, accumRappen: l.projectedAccumRappen, nbvRappen: l.projectedNbvRappen, isFinal: l.isFinal, skipped: l.skipped === true ? 1 : 0 });
    }
  }
  return out;
}

/**
 * STOP 3 (12, 38): the picked plan columns Jahr, Monate, Anfang, Ende and the state of each year. The opening value
 * of a year is the engine's closing book value of the year before (the asset's book value for the first); the
 * charge shows per month as the engine projects it. The plan names what the runs to come book (`catchUp`), so it
 * starts at the first month never booked and marks those months; a booked year lives in Bewegungen.
 */
export function AssetPlanPart({
  workspaceId,
  assetId,
  status,
  nbvRappen,
  curve = false,
}: {
  workspaceId: string;
  assetId: string;
  status: string;
  nbvRappen: number;
  /** Round 3 (37): the kept option C shows the Buchwert curve beside the Plan. */
  curve?: boolean;
}) {
  const t = useT();
  const client = useClient();
  const [years, setYears] = useState<PlanYear[] | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setYears(null);
    setWarning(null);
    if (status === 'disposed' || status === 'archived') {
      setYears([]);
      return;
    }
    void (async () => {
      const res = await client.call('asset_depreciation_schedule', { workspaceId, assetId, fromPeriod: currentPeriod(), catchUp: true });
      if (cancelled) return;
      if (isErr(res.body)) {
        setYears([]);
        return;
      }
      const body = res.body as { lines?: unknown; warning?: unknown };
      setYears(Array.isArray(body.lines) ? planYears(body.lines as ScheduleLine[]) : []);
      setWarning(typeof body.warning === 'string' ? body.warning : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [client, workspaceId, assetId, status]);

  const opening = (y: PlanYear): number => {
    const i = (years ?? []).indexOf(y);
    return i <= 0 ? nbvRappen : (years ?? [])[i - 1]!.nbvRappen;
  };
  /** A year of months never booked says so, a year with some of them says how many. */
  const planState = (y: PlanYear): string => {
    if (y.skipped > 0) return y.skipped === y.months ? t('assets.row.plan.skipped') : t('assets.row.plan.skippedSome', { n: String(y.skipped) });
    return y.isFinal ? t('assets.row.plan.last') : t('assets.row.plan.forecast');
  };
  const columns: DataTableColumn<PlanYear>[] = [
    { key: 'year', header: t('assets.row.plan.year'), render: (y) => y.year },
    { key: 'months', header: t('assets.row.plan.months'), numeric: true, render: (y) => String(y.months) },
    { key: 'open', header: t('assets.row.plan.open'), numeric: true, render: (y) => figure(opening(y)) },
    { key: 'monthly', header: t('assets.row.plan.monthly'), numeric: true, render: (y) => (
      <>
        {figure(y.monthlyRappen)}
        {y.isFinal && y.lastRappen !== y.monthlyRappen && <small className="fa-plan-last">{t('assets.row.plan.lastMonth', { amount: figure(y.lastRappen) })}</small>}
      </>
    ) },
    { key: 'nbv', header: t('assets.row.plan.close'), numeric: true, render: (y) => figure(y.nbvRappen) },
    {
      key: 'state',
      header: t('assets.row.plan.state'),
      fill: true,
      render: (y) => <Status kind={y.isFinal && y.skipped === 0 ? 'inactive' : 'neutral'} label={planState(y)} />,
    },
  ];

  if (years === null) return <Skeleton rows={3} />;
  if (warning === 'units_forecast_required') return <p className="fa-mute">{t('assets.row.plan.units')}</p>;
  if (years.length === 0) return <p className="fa-mute">{t('assets.row.plan.empty')}</p>;
  const table = <DataTable columns={columns} rows={years} rowKey={(y) => y.year} caption={t('assets.row.part.plan')} />;
  if (!curve) return table;
  return (
    <div className="fa-plan-with-curve">
      {table}
      <BookValueCurve years={years} />
    </div>
  );
}

/**
 * Round 3 (37): the Buchwert curve of the kept option C, the shared LineChart (its table twin included). It plots only
 * the engine's figures, each Plan year's closing book value (asset_depreciation_schedule's projectedNbv): nothing is
 * summed or derived, the curve is a picture of the Plan's Ende column.
 */
function BookValueCurve({ years }: { years: readonly PlanYear[] }) {
  const t = useT();
  const label = t('assets.row.plan.curve');
  const first = years[0]?.year ?? '';
  const last = years[years.length - 1]?.year ?? '';
  return (
    <div className="fa-curve">
      <LineChart
        points={years.map((y) => ({ key: y.year, label: y.year, longLabel: y.year, valueMinor: y.nbvRappen }))}
        currency="CHF"
        summary={`${label} ${first}-${last}`}
        labels={{ period: t('assets.row.plan.year'), value: t('assets.register.col.nbv'), table: label }}
      />
    </div>
  );
}

export function AssetMaintenancePart({ workspaceId, assetId }: { workspaceId: string; assetId: string }) {
  const t = useT();
  const cal = useCalendarFormat();
  const client = useClient();
  const [log, setLog] = useState<{ items: MaintenanceLog[]; totalCostRappen: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLog(null);
    void (async () => {
      const res = await client.call('asset_maintenance_log_list', { workspaceId, assetId, status: 'completed' });
      if (cancelled) return;
      setLog(isErr(res.body) ? { items: [], totalCostRappen: 0 } : parseLogs(res.body) ?? { items: [], totalCostRappen: 0 });
    })();
    return () => {
      cancelled = true;
    };
  }, [client, workspaceId, assetId]);

  const columns: DataTableColumn<MaintenanceLog>[] = [
    { key: 'date', header: t('assets.maintenance.col.date'), render: (l) => cal.date(l.logDate) },
    { key: 'type', header: t('assets.maintenance.col.type'), render: (l) => t(`assets.maintenance.type.${l.maintenanceType}`) },
    { key: 'title', header: t('assets.maintenance.col.title'), fill: true, render: (l) => <span title={l.title}>{l.title}</span> },
    { key: 'cost', header: t('assets.maintenance.col.cost'), numeric: true, render: (l) => (l.costRappen === null ? '' : money(l.costRappen)) },
  ];

  if (log === null) return <Skeleton rows={2} />;
  return (
    <div className="fa-part-stack">
      {log.items.length === 0 ? (
        <p className="fa-mute">{t('assets.row.mnt.empty')}</p>
      ) : (
        <DataTable
          columns={columns}
          rows={log.items}
          rowKey={(l) => l.id}
          caption={t('assets.row.part.mnt')}
          footer={[
            { key: 'title', content: t('assets.row.mnt.count', { n: String(log.items.length) }) },
            { key: 'cost', content: money(log.totalCostRappen) },
          ]}
        />
      )}
      <div className="fa-part-acts">
        <Link className="btn btn--ghost btn--sm" to={`/asset-maintenance?asset=${encodeURIComponent(assetId)}`}>
          {t('assets.row.mnt.log')}
        </Link>
      </div>
    </div>
  );
}
