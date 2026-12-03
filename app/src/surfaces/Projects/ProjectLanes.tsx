/**
 * Option C "Fluss der Stunden" on the Projekte page (UI pass 25.11.2026, kept on the owner's word as the value `flow` of
 * `projects.page_layout`): the projects as cards in four status lanes (Entwurf, Aktiv, Pausiert, Abgeschlossen). A card
 * carries the budget bar, the hours and the unbilled value; the clicked card opens the same project detail as the list,
 * under the lanes. Each lane shows its first cards and folds the rest behind "+N".
 */
import { useState, type ReactNode } from 'react';

import { useT, formatMoney } from '../../i18n';
import { formatMinutes } from '../Time/model';
import { BudgetUse, type PlRow } from './BudgetUse';
import { Status } from '../../components/Status';
import type { Project, ProjectStatus } from './model';
import './ProjectLanes.css';

const LANES: readonly ProjectStatus[] = ['draft', 'active', 'on_hold', 'closed'];
/** A lane shows its first cards and folds the rest behind "+N" (STOP 3 B17); the closed lane folds to one. */
const CAP: Readonly<Record<ProjectStatus, number>> = { draft: 6, active: 6, on_hold: 6, closed: 1 };

export function ProjectLanes({
  projects,
  pl,
  contactName,
  openId,
  onOpen,
  detail,
  baseCurrency,
}: {
  projects: readonly Project[];
  pl: ReadonlyMap<string, PlRow>;
  contactName: (project: Project) => string;
  openId: string | null;
  onOpen: (projectId: string) => void;
  detail: (project: Project) => ReactNode;
  baseCurrency: string;
}) {
  const t = useT();
  const [unfolded, setUnfolded] = useState<ReadonlySet<ProjectStatus>>(new Set());
  const open = projects.find((p) => p.id === openId) ?? null;

  return (
    <div className="project-lanes">
      <div className="project-lanes__lanes" role="list" aria-label={t('project.lanes.label')}>
        {LANES.map((lane) => {
          // One count per status, the same filter as the list's tabs (`inTab`, STOP 3 B14).
          const all = projects
            .filter((p) => p.status === lane)
            .sort((a, b) => (b.endsOn ?? b.startsOn ?? '').localeCompare(a.endsOn ?? a.startsOn ?? ''));
          const capped = unfolded.has(lane) ? all : all.slice(0, CAP[lane]);
          const shown = open !== null && open.status === lane && !capped.includes(open) ? [...capped, open] : capped;
          const minutes = all.reduce((sum, p) => sum + (pl.get(p.id)?.timeMinutes ?? 0), 0);
          const rest = all.length - shown.length;
          return (
            <section key={lane} className="project-lanes__lane" role="listitem" aria-label={t(`project.status.${lane}`)}>
              <header className="project-lanes__head">
                <span className="project-lanes__title">{t(`project.status.${lane}`)}</span>
                <span className="project-lanes__count t-num">{all.length}</span>
                <span className="project-lanes__sum t-num">{formatMinutes(minutes)}</span>
              </header>
              {shown.map((p) => {
                const r = pl.get(p.id);
                const over = r?.overBudget === true;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`project-lanes__card${openId === p.id ? ' project-lanes__card--on' : ''}`}
                    aria-expanded={openId === p.id}
                    onClick={() => onOpen(p.id)}
                  >
                    <span className="project-lanes__name" title={p.name}>
                      {p.name}
                    </span>
                    <span className="project-lanes__sub">
                      {p.code} · {contactName(p)}
                    </span>
                    <BudgetUse bp={r?.budgetUsedBp} over={over} label={over ? t('project.budget.over') : t('project.col.use')} />
                    <span className="project-lanes__figures">
                      <span className="t-num">
                        {r?.timeMinutes === undefined
                          ? ''
                          : p.budgetHours > 0
                            ? t('project.budget.hoursOf', { actual: formatMinutes(r.timeMinutes), budget: formatMinutes(Math.round(p.budgetHours * 60)) })
                            : formatMinutes(r.timeMinutes)}
                      </span>
                      {r?.unbilledMinor !== undefined && r.unbilledMinor > 0 && <span className="t-money">{formatMoney(r.unbilledMinor, baseCurrency)}</span>}
                    </span>
                    {over && <Status kind="warn" label={t('project.budget.over')} />}
                  </button>
                );
              })}
              {rest > 0 && (
                <button
                  type="button"
                  className="project-lanes__more"
                  title={t('project.lanes.more', { count: String(rest) })}
                  aria-label={t('project.lanes.more', { count: String(rest) })}
                  onClick={() => setUnfolded(new Set([...unfolded, lane]))}
                >
                  +{rest}
                </button>
              )}
            </section>
          );
        })}
      </div>
      {open !== null && <div className="project-lanes__under">{detail(open)}</div>}
    </div>
  );
}

export default ProjectLanes;
