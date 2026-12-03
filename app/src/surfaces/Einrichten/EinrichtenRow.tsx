/**
 * The one Einrichten row on the Übersicht (owner answer 1 of 02.12.2026, replacing the old setup card): the page's
 * name, how much is open, the step suggested next, and a link to `/einrichten`. It follows `setup.overview_row`
 * (only while something is open by default, always, or off); it never blocks the page beneath it.
 *
 * The next step reads "-> Konto für die QR-Rechnung". The agent mark (the robot) stands there only when the agent
 * really asked a question on that step: one agent mark across the Studio, never a decoration (judge r2).
 */
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { AgentMarkGlyph, ChevronRightGlyph } from '../../components/icons';
import { say } from './model';
import { useEinrichtenOverviewRow } from './visibility';
import './EinrichtenRow.css';

export function EinrichtenRow({ workspaceId }: { workspaceId: string | null }) {
  const { t, locale } = useI18n();
  const row = useEinrichtenOverviewRow(workspaceId);
  if (row === null) return null;
  const status = row === 'always' ? null : row;
  const next = status?.next !== null && status !== null ? status.steps.find((s) => s.id === status.next) : undefined;
  const asked = next !== undefined && status !== null && status.asked.some((a) => a.stepId === next.id);
  const href = next !== undefined ? `/einrichten?area=${encodeURIComponent(next.area)}&step=${encodeURIComponent(next.id)}` : '/einrichten';
  return (
    <Link className="ein-row" to={href} data-testid="einrichten-row">
      <span className="ein-row-name">{t('einrichten.title')}</span>
      {status !== null && status.openCount > 0 ? <span className="ein-row-count">{t('einrichten.business.open', { n: status.openCount })}</span> : null}
      {next !== undefined ? (
        <span className="ein-row-next" title={asked ? t('einrichten.asked.tip') : t('einrichten.next')}>
          {asked ? <AgentMarkGlyph size={16} /> : <span aria-hidden="true">{'→'}</span>}
          {say(next.label, locale)}
        </span>
      ) : null}
      <ChevronRightGlyph size={16} className="ein-row-chev" />
    </Link>
  );
}
