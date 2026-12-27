/**
 * What opens below a step of the year (G22 §11.3): the items of that group, one line each, with the same acts as in
 * their checklist. Three groups keep the month's own control above their items (accruals, provisions, exchange rates),
 * and then the item's line carries no second posting button.
 */
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { formatMonth } from '../../lib/format';
import { AccrualEditor } from '../Periods/AccrualEditor';
import { offersTaxDraft, RunDetail } from '../Checklists/RunDetail';
import { accrualMonth } from '../Checklists/YearDrafts';
import type { StepProps } from './acts';
import { BankBalances } from './BankBalances';
import { linesOf, pointOf } from './bankLines';
import { num, questionOf, rec, type StepView } from './model';
import { FxStep } from './FxStep';

const OWN_CONTROL = new Set(['accruals', 'provisions', 'fx']);

/** The drafts of the year the step names (`detail.waiting`), per month they are dated in; those of `shown` stand in a list already. */
function draftMonths(step: StepView, shown: string | null): [month: string, count: number][] {
  const months = new Map<string, number>();
  for (const raw of Array.isArray(step.detail.waiting) ? step.detail.waiting : []) {
    const dated = rec(raw)?.dated;
    if (typeof dated !== 'string' || dated === shown) continue;
    months.set(dated.slice(0, 7), (months.get(dated.slice(0, 7)) ?? 0) + (num(rec(raw)?.count) ?? 0));
  }
  return [...months];
}

/** Each draft is booked or dropped in the month it is dated in, where its step lists the whole month (D334). */
function DraftMonths({ months }: { months: readonly [month: string, count: number][] }) {
  const { t, locale } = useI18n();
  if (months.length === 0) return null;
  return (
    <div className="clo-acts" role="group" aria-label={t('closing.yearDrafts')}>
      {months.map(([month, count]) => (
        <Link key={month} className="btn btn--secondary btn--sm" to={accrualMonth(month)}>
          {formatMonth(month, locale)} <span className="t-num">{count}</span>
        </Link>
      ))}
    </div>
  );
}

export function YearStep(props: StepProps & { sealResult: { minor: number; currency: string } | null }) {
  const { workspaceId, view, step, locked, acts, sealResult } = props;
  const canManage = useCan(CAP.manageChecklists);
  const canFile = useCan(CAP.vatFile);
  const canPost = useCan(CAP.post);
  const canPeriods = useCan(CAP.managePeriods);
  // A year sealed before the lines existed keeps the answer it had, in the items below.
  if (step.stepId === 'bank_balance' && (linesOf(view) !== null || pointOf(view)?.status === 'skipped')) return <BankBalances key={view.period} {...props} />;
  const own = OWN_CONTROL.has(step.stepId);
  // The question comes first, and what follows from «Ja» only after it: nothing is asked for, ticked or offered before.
  // A draft or a booking that stands is shown whatever was answered. The tax provision is one too: its step sends here to its draft.
  const question = questionOf(view, step);
  const booked = view.checklist.items.find((i) => i.itemId === 'accruals_posted')?.status === 'done';
  const asked = question === undefined || question.choice?.optionId === 'yes' || view.checklist.items.some((i) => (step.itemIds.includes(i.itemId) || (step.stepId === 'provisions' && i.itemId === 'tax_provision_posted')) && i.evidenceKind === 'posting' && i.probeResult !== null && (i.probeResult.found || Array.isArray(i.probeResult.detail.draftIds) && i.probeResult.detail.draftIds.length > 0));
  const follow = step.itemIds.filter((id) => id !== question?.itemId && (id !== 'accruals_reversed_next_year' || booked));
  const items = (ids: readonly string[]) => (
    <RunDetail
      run={view.checklist}
      items={ids}
      postedAbove={own}
      stepDue={step.dueAt}
      workspaceId={workspaceId}
      canManage={canManage}
      canFile={canFile}
      canPost={canPost}
      canPeriods={canPeriods}
      working={acts.working}
      currency={view.baseCurrency}
      refusal={acts.refusal}
      sealResult={sealResult}
      onComplete={acts.complete}
      onSkip={acts.skip}
      onReopen={acts.reopen}
      onAct={acts.run}
      onAbandon={() => undefined}
      onReload={() => acts.changed()}
    />
  );
  // The last day's drafts need no way of their own only while something below holds them: the step's list, or the tax line's act.
  const listed = own ? asked : offersTaxDraft(view.checklist, canManage);
  return (
    <>
      {step.code === 'drafts' && <DraftMonths months={draftMonths(step, listed ? view.periodEnd : null)} />}
      {step.stepId === 'fx' && step.code !== 'not_applicable' && <FxStep key={view.period} {...props} />}
      {question !== undefined && items([question.itemId])}
      {asked && (step.stepId === 'accruals' || step.stepId === 'provisions') && (
        <AccrualEditor workspaceId={workspaceId} periodEnd={view.periodEnd} only={step.stepId === 'accruals' ? 'accrual' : 'provision'} locked={locked} onChanged={() => acts.changed()} />
      )}
      {asked && follow.length > 0 && items(follow)}
    </>
  );
}
