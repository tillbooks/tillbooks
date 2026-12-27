/**
 * THE BAND UNDER A KEY FIGURE of the Übersicht (`overview.figure_open = band`): the band of Insights with the figure's
 * own chart, and two ways on: into Insights, on the same figure with the same value open where the person's board has
 * it, and to the page the key figure opened before.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { usePageLocked } from '../../lib/page-access';
import { useWorkspaceId } from '../../app/workspace';
import { useBackHere } from '../../components/SurfaceHeader';
import type { BandJoin } from '../../components/workspace/bandLine';
import { DataBand } from '../Insights/DataBand';
import type { InsightValueRef } from '../Insights/model';
import '../Insights/Insights.css';

export interface FigureBandProps {
  /** The chart the key figure is (`figureChart`). */
  chart: Record<string, unknown>;
  name: string;
  value: InsightValueRef | null;
  onValue: (value: InsightValueRef | null) => void;
  onClose: () => void;
  backName: string;
  joined: BandJoin;
  /** The page the key figure opens (its way on before the band). */
  page: { to: string; state: unknown };
}

/** The address of Insights on this figure: the chart of the person's board that measures the same, grouped the same way first. */
export function insightsHref(charts: readonly { id: string; measure: string; groupBy: string }[], chart: Record<string, unknown>, value: InsightValueRef | null): string {
  const same = charts.filter((c) => c.measure === chart['measure']);
  const hit = same.find((c) => c.groupBy === chart['groupBy']) ?? same[0];
  if (hit === undefined) return '/insights';
  const query = new URLSearchParams({ figure: hit.id });
  if (value !== null && hit.groupBy === chart['groupBy']) {
    query.set('value', value.key);
    query.set('series', value.series);
  }
  return `/insights?${query.toString()}`;
}

export function FigureBand({ chart, name, value, onValue, onClose, backName, joined, page }: FigureBandProps) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const insightsLocked = usePageLocked('insights');
  const back = useBackHere(backName);
  const [charts, setCharts] = useState<{ id: string; measure: string; groupBy: string }[]>([]);

  useEffect(() => {
    if (workspaceId === null || insightsLocked) return undefined;
    let live = true;
    void client.call('insights_board_get', { workspaceId }).then((res) => {
      if (!live || isErr(res.body)) return;
      const list = (res.body as { charts?: unknown }).charts;
      if (Array.isArray(list)) setCharts(list as { id: string; measure: string; groupBy: string }[]);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, insightsLocked]);

  return (
    <DataBand
      source={{ chart }}
      name={name}
      value={value}
      onValue={onValue}
      onClose={onClose}
      backName={backName}
      joined={joined}
      page={page}
      ways={
        insightsLocked ? null : (
          <Link className="btn btn--secondary btn--sm" to={insightsHref(charts, chart, value)} state={back}>
            {t('insights.band.toInsights')}
          </Link>
        )
      }
    />
  );
}
