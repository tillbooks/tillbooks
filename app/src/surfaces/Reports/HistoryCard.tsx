/**
 * The states of an own report, newest first (D315): what changed, when and by whom, and the way back to each. Going back
 * adds a state, so nothing is lost.
 */
import { useEffect, useMemo, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { ErrorBanner, Skeleton } from '../../components/states';
import type { Err } from '../../lib/client';
import { actorWords } from '../Agent/vorschlagView';
import { InPlace } from './Cards';
import { COMPARE_LABEL } from './model';
import { parseVersions, ruleWords, scheduleWords, type ReportVersion } from './saved';

export interface HistoryCardProps {
  reportId: string;
  /** Changes with every change of the report, so an open history shows it. */
  stamp: string;
  busy: boolean;
  /** Without the right to write the states are only read. */
  canRestore: boolean;
  onRestore: (version: number, newest: number) => void;
  onClose: () => void;
}

/** An instant as the day and the minute in Zürich. */
function moment(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich' }).format(date);
  const time = new Intl.DateTimeFormat('de-CH', { timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit' }).format(date);
  return `${formatDate(day)}, ${time}`;
}

export function HistoryCard({ reportId, stamp, busy, canRestore, onRestore, onClose }: HistoryCardProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [versions, setVersions] = useState<ReportVersion[] | null>(null);
  const [failed, setFailed] = useState<Err | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    void (async () => {
      const response = await client.call('reports_history', { workspaceId, reportId });
      if (!live) return;
      setFailed(isErr(response.body) ? response.body : null);
      if (!isErr(response.body)) setVersions(parseVersions((response.body as { versions?: unknown }).versions));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, reportId, stamp, again]);

  const rows = useMemo(() => {
    const newestName = versions?.[0]?.name;
    const words = (version: ReportVersion, before: ReportVersion | undefined): string => {
      if (before === undefined) return version.name === newestName ? t('reports.history.made') : `${t('reports.history.made')}: ${version.name}`;
      const parts: string[] = [];
      const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
      if (version.name !== before.name) parts.push(t('reports.history.name', { name: version.name }));
      if (differs(version.statement?.period, before.statement?.period) && version.statement !== null) parts.push(ruleWords(version.statement.period, t));
      if (version.statement?.compare !== before.statement?.compare && version.statement !== null) parts.push(t(COMPARE_LABEL[version.statement.compare]));
      if (version.statement?.accountId !== before.statement?.accountId) parts.push(t('reports.account'));
      if (version.source !== before.source) parts.push(t('reports.own.source'));
      if (differs(version.filters, before.filters)) parts.push(t('reports.history.filters'));
      if (differs(version.columns, before.columns)) parts.push(t('reports.list.columns'));
      if (version.schedule !== before.schedule) parts.push(`${t('reports.action.schedule')}: ${scheduleWords(version.schedule, t) ?? t('reports.history.none')}`);
      if (differs(version.recipients, before.recipients)) parts.push(`${t('reports.schedule.recipients')}: ${version.recipients.length === 0 ? t('reports.history.none') : version.recipients.join(', ')}`);
      if (version.format !== before.format) parts.push(version.format.toUpperCase());
      return parts.join(', ');
    };
    return (versions ?? []).map((version, index, all) => ({ version, words: words(version, all[index + 1]) }));
  }, [versions, t]);

  const newest = versions?.[0]?.version;
  return (
    <InPlace label={t('reports.action.history')} head={null} onClose={onClose}>
      {failed !== null ? (
        <ErrorBanner error={failed} message={t('reports.history.failed')} onRetry={() => setAgain((n) => n + 1)} context="read" />
      ) : versions === null || newest === undefined ? (
        <Skeleton />
      ) : (
        <ol className="rp-history" aria-label={t('reports.action.history')}>
          {rows.map(({ version, words }) => (
            <li key={version.version}>
              <span className="rp-dim">{moment(version.at)}</span>
              <span className="rp-history-words">{words}</span>
              <span className="rp-dim">{version.actor === null ? '' : actorWords(t, version.actor)}</span>
              {version.version === newest || !canRestore ? null : (
                <button type="button" className="rp-link" disabled={busy} onClick={() => onRestore(version.version, newest)}>
                  {t('reports.history.back')}
                </button>
              )}
            </li>
          ))}
        </ol>
      )}
    </InPlace>
  );
}
