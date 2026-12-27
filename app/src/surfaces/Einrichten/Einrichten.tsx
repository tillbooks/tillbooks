/**
 * EINRICHTEN (`/einrichten`, owner pick of 02.12.2026, option A "Bereiche"): what is set up, what is open and what
 * each step makes possible, in one page that is never finished and never a gate.
 *
 *  - The header: the title and "19 von 36" on one line; right of it the agent's open questions as one dashed pill
 *    with the robot, and the page gear.
 *  - "Das geht 4 von 14" on ONE line: ready outcomes first, then missing ones with the bare count of open steps,
 *    the rest folded into "+9". On a phone it is one folded row.
 *  - The areas as folding rows (icon, name, the agent's questions, "x von y", a chevron right or down), each opening
 *    in place to its steps (`StepRow`).
 *  - Right of them: the agent's answers as one dashed proposal, then "Dein Betrieb" in compact rows. Below 1024px
 *    the two columns become the tabs "Schritte" and "Dein Betrieb".
 *  - The goals view (`setup.hub_layout = goals`, option C): "Fehlt noch etwas" with the missing goals, "Weitere
 *    Schritte", and "Geht schon" with the ready goals (on a phone a folded row on top).
 *  - Steps a person set aside sit under "Nicht relevant" and can come back.
 *
 * Everything shown is `setup_status`, derived from the books on every read; the page writes only through each
 * step's own verb and `settings_set`, then reads again. The URL keeps the open area and step (`?area=&step=`), so a
 * link from the Übersicht or an agent opens the right place. The layout, which steps show and whether the page opens
 * on the suggested step are the person's preferences (`setup.*`, the page gear, D172).
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useI18n } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { usePref } from '../../lib/prefs';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { AgentMarkGlyph as RobotGlyph, ChevronRightGlyph } from '../../components/icons';
import { BusinessCard } from './BusinessCard';
import { OutcomeGlyph, OutcomeStrip } from './OutcomeStrip';
import { ProposalRow } from './ProposalRow';
import { StepRow, newKey } from './StepRow';
import { AreaIcon } from './AreaIcon';
import { useSetupStatus } from './useSetupStatus';
import { announceSetupChanged, groupByGoal, isCounted, isSatisfied, say, type GoalGroup, type QuestionView, type SetupStatusView, type StepView } from './model';
import './Einrichten.css';

/** The person view keys the page gear shows, the layout first. */
export const EINRICHTEN_VIEW_KEYS = ['setup.hub_layout', 'setup.show', 'setup.suggest_next'] as const;

/** Below this width the two columns are tabs. */
const NARROW = '(max-width: 1023px)';

function useNarrow(): boolean {
  const query = useMemo(() => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(NARROW) : null), []);
  const [narrow, setNarrow] = useState(query?.matches ?? false);
  useEffect(() => {
    if (query === null) return;
    const on = () => setNarrow(query.matches);
    query.addEventListener?.('change', on);
    return () => query.removeEventListener?.('change', on);
  }, [query]);
  return narrow;
}

export function Einrichten() {
  const workspaceId = useWorkspaceId();
  const { t } = useI18n();
  if (workspaceId === null) return <NoWorkspaceState body={t('einrichten.noWorkspace')} />;
  return <EinrichtenSurface key={workspaceId} workspaceId={workspaceId} />;
}

function EinrichtenSurface({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const [show] = usePref<string>('setup.show');
  const [suggest] = usePref<string>('setup.suggest_next');
  const read = useSetupStatus(workspaceId, show === 'all' ? 'all' : 'needed');
  const { status } = read;
  const [params, setParams] = usePageParams();
  const client = useClient();
  const [skipError, setSkipError] = useState<Err | null>(null);
  const [pane, setPane] = useState<'steps' | 'business'>('steps');

  const changed = useCallback(() => {
    announceSetupChanged();
    read.reload();
  }, [read]);

  const [layout] = usePref<string>('setup.hub_layout');
  const goalsLayout = layout === 'goals';
  const groups = useMemo(() => (status !== null && goalsLayout ? groupByGoal(status) : null), [status, goalsLayout]);
  // The open group: an area id (areas) or an outcome id or "more" (goals). `setup.suggest_next`: by default the first
  // unfinished group in page order (hub judge r4), `on` the group of the suggested step, `off` none.
  const firstOpenGroup = (): string | null => {
    if (status === null) return null;
    const unfinished = (steps: readonly StepView[]) => steps.some((s) => s.state === 'open');
    if (groups === null) {
      const area = status.areas.find((a) => unfinished(status.steps.filter((s) => s.area === a.id && !s.skipped)));
      return area?.id ?? null;
    }
    const goal = groups.goals.find((g) => g.outcome.state !== 'ready' && unfinished(g.steps));
    return goal?.outcome.id ?? (unfinished(groups.rest) ? MORE_GROUP : null);
  };
  const defaultGroup = (): string | null => {
    if (status === null || suggest === 'off') return null;
    if (suggest !== 'on') return firstOpenGroup();
    if (status.next === null) return null;
    if (groups === null) return status.steps.find((s) => s.id === status.next)?.area ?? null;
    return groups.goals.find((g) => g.outcome.state === 'missing' && g.steps.some((s) => s.id === status.next))?.outcome.id ?? (groups.rest.some((s) => s.id === status.next) ? MORE_GROUP : null);
  };
  const openArea = params.get('area') ?? defaultGroup();
  const openStep = params.get('step');
  const setOpen = (area: string | null, step: string | null) => {
    const next = new URLSearchParams(params);
    if (area === null) next.delete('area');
    else next.set('area', area);
    if (step === null) next.delete('step');
    else next.set('step', step);
    setParams(next, { replace: true });
  };

  const skip = async (step: StepView, aside: boolean) => {
    if (status === null) return;
    const now = new Set(status.steps.filter((s) => s.skipped).map((s) => s.id));
    if (aside) now.add(step.id);
    else now.delete(step.id);
    const value = [...now].join(',');
    setSkipError(null);
    const { body } =
      value === ''
        ? await client.call('settings_reset', { workspaceId, key: 'setup.skipped_steps', idempotencyKey: newKey('setup-skip') })
        : await client.call('settings_set', { workspaceId, key: 'setup.skipped_steps', value, idempotencyKey: newKey('setup-skip') });
    if (isErr(body)) setSkipError(body);
    changed();
  };

  const counted = status?.steps.filter(isCounted) ?? [];
  const done = counted.filter((s) => isSatisfied(s.state)).length;
  const askedOpen = status?.asked.filter((q) => status.steps.some((s) => s.id === q.stepId && s.state === 'open')).length ?? 0;

  const viewProps = (onArea: (id: string) => void) => ({
    openArea,
    openStep,
    onArea,
    onStep: (group: string, id: string) => setOpen(group, id === openStep ? null : id),
    onSkip: (s: StepView, aside: boolean) => void skip(s, aside),
    onChanged: changed,
  });
  const toggleGroup = (id: string) => setOpen(id === openArea ? '' : id, null);

  return (
    <section className="ein" aria-labelledby="ein-title" data-layout={goalsLayout ? 'goals' : 'areas'} data-pane={pane}>
      <SurfaceHeader
        title={t('einrichten.title')}
        titleId="ein-title"
        help={<SurfaceHelp surface="Einrichten" />}
        titleAside={
          status !== null ? (
            <span className="ein-total" title={t('einrichten.total.tip')}>
              {t('einrichten.total.count', { done, of: counted.length })}
            </span>
          ) : undefined
        }
        actions={
          <>
            {askedOpen > 0 ? (
              <span className="ein-asked-pill" title={t('einrichten.asked.tip')}>
                <RobotGlyph size={16} />
                {t(askedOpen === 1 ? 'einrichten.asked.one' : 'einrichten.asked.many', { n: askedOpen })}
              </span>
            ) : null}
            <PageViewMenu keys={EINRICHTEN_VIEW_KEYS} allHref="/my-settings?area=setup" />
          </>
        }
      />
      {read.error === null ? null : read.error.error === 'permission_denied' ? (
        <PermissionDenied />
      ) : (
        <ErrorBanner error={read.error} context="read" onRetry={read.reload} />
      )}
      {skipError !== null ? <ErrorBanner error={skipError} /> : null}
      {status === null ? (
        read.error === null ? <Skeleton rows={6} /> : null
      ) : (
        <>
          {groups === null ? (
            <OutcomeStrip
              outcomes={status.outcomes}
              steps={status.steps}
              onOpenStep={(id) => {
                setPane('steps');
                setOpen(status.steps.find((s) => s.id === id)?.area ?? null, id);
              }}
            />
          ) : null}
          <div className="ein-tabs">
            <Segmented
              label={t('einrichten.tabs.label')}
              value={pane}
              onChange={(v) => setPane(v)}
              options={[
                { value: 'steps', label: t('einrichten.tabs.steps') },
                { value: 'business', label: t('einrichten.tabs.business') },
              ]}
            />
          </div>
          <div className="ein-cols">
            <div className="ein-main">
              {groups !== null ? (
                <GoalsView status={status} groups={groups} {...viewProps(toggleGroup)} />
              ) : (
                <AreasView status={status} {...viewProps(toggleGroup)} />
              )}
              <SetAside status={status} onSkip={(s) => void skip(s, false)} />
            </div>
            <aside className="ein-side">
              <ProposalRow proposals={status.proposals} questions={status.questions} onChanged={changed} />
              <BusinessCard questions={status.questions} proposals={status.proposals} betriebsart={status.book.betriebsart} betriebsartChosen={status.book.betriebsartChosen !== false} onChanged={changed} />
            </aside>
          </div>
        </>
      )}
    </section>
  );
}

interface ViewProps {
  readonly status: SetupStatusView;
  readonly openArea: string | null;
  readonly openStep: string | null;
  readonly onArea: (id: string) => void;
  readonly onStep: (area: string, id: string) => void;
  readonly onSkip: (step: StepView, aside: boolean) => void;
  readonly onChanged: () => void;
}

/** Option A: the areas as folding rows, each with its icon, its open agent questions and "x von y". */
function AreasView(props: ViewProps) {
  const { t, locale } = useI18n();
  const { status } = props;
  const vat = status.questions.find((q) => q.key === 'setup.vat_liable');
  const byArea = useMemo(() => {
    const m = new Map<string, StepView[]>();
    for (const s of status.steps) {
      if (s.skipped) continue;
      const list = m.get(s.area) ?? [];
      list.push(s);
      m.set(s.area, list);
    }
    return m;
  }, [status.steps]);

  return (
    <ul className="ein-card ein-areas" aria-label={t('einrichten.areas.label')}>
      {status.areas.map((a) => {
        const steps = byArea.get(a.id) ?? [];
        if (steps.length === 0) return null;
        return (
          <GroupRow
            key={a.id}
            id={a.id}
            name={say(a.label, locale)}
            glyph={<span className="ein-area-icon" aria-hidden="true"><AreaIcon area={a.id} /></span>}
            done={a.done}
            of={a.of}
            steps={steps}
            vat={vat}
            {...props}
          />
        );
      })}
    </ul>
  );
}

/** The group id of the goals view's "Weitere Schritte", the steps that serve no outcome. */
const MORE_GROUP = 'more';

/**
 * Option C, the layout `setup.hub_layout = goals`: "Fehlt noch etwas" (each missing goal opening to exactly the
 * steps it needs), "Weitere Schritte" (the MWST steps at its end), then "Geht schon" with the ready goals. On a
 * phone "Geht schon" is one folded row on top.
 */
function GoalsView({ groups, ...props }: ViewProps & { groups: { goals: readonly GoalGroup[]; rest: readonly StepView[] } }) {
  const { t, locale } = useI18n();
  const narrow = useNarrow();
  const [readyOpen, setReadyOpen] = useState(false);
  const vat = props.status.questions.find((q) => q.key === 'setup.vat_liable');
  const tally = (steps: readonly StepView[]) => {
    const counted = steps.filter(isCounted);
    return { done: counted.filter((s) => isSatisfied(s.state)).length, of: counted.length };
  };
  const missing = groups.goals.filter((g) => g.outcome.state !== 'ready');
  const ready = groups.goals.filter((g) => g.outcome.state === 'ready');
  const goalRow = (g: GoalGroup) => (
    <GroupRow
      key={g.outcome.id}
      id={g.outcome.id}
      goal={g.outcome.id}
      name={say(g.outcome.label, locale)}
      glyph={<span className={`ein-glyph ein-glyph--${g.outcome.state === 'ready' ? 'ok' : g.outcome.state === 'missing' ? 'open' : 'off'}`}><OutcomeGlyph state={g.outcome.state} /></span>}
      steps={g.steps}
      vat={vat}
      {...tally(g.steps)}
      {...props}
    />
  );
  const readyCard =
    ready.length > 0 ? (
      narrow ? (
        <section className="ein-card ein-goal-ready ein-goal-ready--fold" aria-label={t('einrichten.goals.ready')}>
          <button type="button" className="ein-strip-fold ein-strip-fold--always" aria-expanded={readyOpen} onClick={() => setReadyOpen((v) => !v)}>
            <span className="ein-strip-title">{t('einrichten.goals.ready')}</span>
            <span className="ein-strip-count">{t('einrichten.strip.count', { ready: ready.length, all: groups.goals.length })}</span>
            <ChevronRightGlyph size={16} className="ein-chev" />
          </button>
          {readyOpen ? <ul className="ein-areas">{ready.map(goalRow)}</ul> : null}
        </section>
      ) : (
        <section className="ein-card ein-goal-ready" aria-labelledby="ein-goals-ready">
          <header className="ein-card-head ein-card-head--line">
            <h2 id="ein-goals-ready" className="ein-card-title">{t('einrichten.goals.ready')}</h2>
            <span className="ein-card-count">{ready.length}</span>
          </header>
          <ul className="ein-areas">{ready.map(goalRow)}</ul>
        </section>
      )
    ) : null;

  return (
    <div className="ein-goals" aria-label={t('einrichten.goals.label')} role="group">
      {narrow ? readyCard : null}
      {missing.length > 0 ? (
        <section className="ein-card" aria-labelledby="ein-goals-missing">
          <header className="ein-card-head ein-card-head--line">
            <h2 id="ein-goals-missing" className="ein-card-title">{t('einrichten.goals.missing')}</h2>
            <span className="ein-card-count">{missing.length}</span>
          </header>
          <ul className="ein-areas">{missing.map(goalRow)}</ul>
        </section>
      ) : null}
      {groups.rest.length > 0 ? (
        <ul className="ein-card ein-areas">
          <GroupRow
            id={MORE_GROUP}
            name={t('einrichten.goals.more')}
            glyph={<span className="ein-glyph ein-glyph--open"><OutcomeGlyph state="missing" /></span>}
            steps={groups.rest}
            vat={vat}
            {...tally(groups.rest)}
            {...props}
          />
        </ul>
      ) : null}
      {narrow ? null : readyCard}
    </div>
  );
}

/** One folding row of either layout: its glyph, name, open agent questions, "x von y", a chevron, and its steps. */
function GroupRow({
  id,
  name,
  glyph,
  done,
  of,
  steps,
  vat,
  status,
  openArea,
  openStep,
  onArea,
  onStep,
  onSkip,
  onChanged,
  goal,
}: ViewProps & {
  id: string;
  /** In the goals view, the outcome this row is: its steps never cue it again ("-> QR-Rechnung stellen" under itself). */
  goal?: string;
  name: string;
  glyph?: ReactNode;
  done: number;
  of: number;
  steps: readonly StepView[];
  vat: QuestionView | undefined;
}) {
  const { t } = useI18n();
  const open = openArea === id;
  const asked = status.asked.filter((q) => steps.some((s) => s.id === q.stepId && s.state === 'open')).length;
  return (
    <li className="ein-area" data-area={id} data-open={open ? 'true' : undefined}>
      <button type="button" className="ein-area-head" aria-expanded={open} onClick={() => onArea(id)}>
        {glyph ?? null}
        <span className="ein-area-title">
          <span className="ein-area-name">{name}</span>
          {asked > 0 ? (
            <span className="ein-area-asked" title={t('einrichten.asked.tip')}>
              <RobotGlyph size={16} />
              <span className="ein-area-asked-words">{t(asked === 1 ? 'einrichten.asked.one' : 'einrichten.asked.many', { n: asked })}</span>
            </span>
          ) : null}
        </span>
        {of > 0 ? (
          <span className="ein-area-count" data-complete={done === of ? 'true' : undefined}>
            {t('einrichten.area.count', { done, of })}
          </span>
        ) : (
          <span className="ein-area-count" />
        )}
        <ChevronRightGlyph size={16} className="ein-chev" />
      </button>
      {open ? (
        <ul className="ein-steps">
          {steps.map((s) => (
            <StepRow
              key={s.id}
              step={s}
              open={openStep === s.id}
              onToggle={() => onStep(id, s.id)}
              outcomes={goal === undefined ? status.outcomes : status.outcomes.filter((o) => o.id !== goal)}
              asked={status.asked.filter((q) => q.stepId === s.id)}
              vatQuestion={s.id === 'B7' ? vat : undefined}
              onSkip={(aside) => onSkip(s, aside)}
              onChanged={onChanged}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** "Nicht relevant": the steps a person set aside, each can come back. */
function SetAside({ status, onSkip }: { status: SetupStatusView; onSkip: (step: StepView) => void }) {
  const { t, locale } = useI18n();
  const aside = status.steps.filter((s) => s.skipped);
  if (aside.length === 0) return null;
  return (
    <section className="ein-card ein-aside" aria-labelledby="ein-aside-title">
      <header className="ein-card-head ein-card-head--line">
        <h2 id="ein-aside-title" className="ein-card-title">
          {t('einrichten.aside.title')}
        </h2>
        <span className="ein-card-count">{aside.length}</span>
      </header>
      <ul className="ein-steps">
        {aside.map((s) => (
          <li key={s.id} className="ein-step" data-step={s.id} data-state="not_relevant">
            <div className="ein-step-row">
              <span className="ein-step-go ein-step-go--static">
                <span className="ein-step-label">{say(s.label, locale)}</span>
              </span>
              <span className="ein-step-tools">
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => onSkip(s)}>
                  {t('einrichten.menu.unskip')}
                </button>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default Einrichten;
