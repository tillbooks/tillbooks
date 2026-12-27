/**
 * The steps of a period, one line each on the shared table: what it is, how it stands, who, until when, when done. A
 * line opens below itself (one at a time, its address in the URL), the heads sort and filter (D262), and the done
 * steps fold into one line when the person asked for that.
 */
import { useState, type ReactNode } from 'react';

import { ChevronRightGlyph, DoneCheckGlyph, NotNeededGlyph, OpenRingGlyph, StatusWarnGlyph } from '../../components/icons';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { formatMoney, useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { stepWordOf } from './bankLines';
import { lastDayBefore, questionOf } from './model';
import type { ActorView, PeriodView, StepView } from './model';
import { dayMonth, Difference } from './parts';
import { Tooltip } from '../../components/Tooltip';

type T = (key: string, params?: Record<string, string | number>) => string;

/** Who settled a step: the books themselves (TILL), an agent, or a person by name. */
export function actorName(t: T, by: ActorView | null): string {
  if (by === null) return '';
  return by.kind === 'member' && by.name !== null ? by.name : t(`closing.who.${by.kind}`);
}

export function stateWords(t: T, view: PeriodView, step: StepView): string {
  // A month's card says once in its head from when it can be closed; a year's steps say it each, beside those that already count.
  if (step.state === 'waiting' && step.code !== 'months_closed') return view.kind === 'year' ? t('closing.from', { date: dayMonth(lastDayBefore(view.periodEnd, -1)) }) : '';
  const bank = bankWord(view, step);
  if (bank !== null) return t(`closing.balances.step.${bank.key}`, { count: bank.count });
  const differs = step.code === 'differs' && typeof step.detail.differenceMinor === 'number' ? step.detail.differenceMinor : null;
  if (differs !== null) return `${differsWord(t, step)} ${formatMoney(differs, view.baseCurrency)}`;
  // A year's step that hangs on a question is not «3 of 4 open» while the question is: the rest may not come at all. A
  // draft that waits is there whatever the answer (D334).
  if (view.kind === 'year' && step.state === 'open' && step.code !== 'drafts' && questionOf(view, step)?.status === 'open') return t('closing.code.unanswered');
  const params = { count: step.count ?? 0, total: step.total ?? 0 };
  if (step.code === 'drafts' && step.count === 1) return t('closing.code.drafts_one');
  if (step.code === 'claims_open' && step.count === 1) return t('closing.code.claims_open_one');
  const one = step.count === 1 ? `closing.code.${step.stepId}_${step.code}_one` : null;
  const own = `closing.code.${step.stepId}_${step.code}`;
  // The step's own word when it has one («2 Kurse fehlen»), else the word every step shares («nicht nötig»).
  return OWN_ONE.has(`${step.stepId}_${step.code}`) && one !== null ? t(one, params) : OWN.has(`${step.stepId}_${step.code}`) ? t(own, params) : t(`closing.code.${step.code}`, params);
}

/** The year's bank step says what its accounts wait for, instead of how many items of the checklist are open. */
const bankWord = (view: PeriodView, step: StepView) => (view.kind === 'year' && step.stepId === 'bank_balance' && step.state === 'open' ? stepWordOf(view) : null);

const OWN = new Set(['entries_complete', 'bank_reconciled', 'debtors_matches', 'creditors_matches', 'accruals_booked', 'fx_booked', 'receipts_missing']);
/** The account the open invoices are held against, named beside the figure. */
const DIFFERS_FROM = new Set(['debtors', 'creditors']);
const differsWord = (t: T, step: StepView) => t(DIFFERS_FROM.has(step.stepId) ? `closing.code.${step.stepId}_differs` : 'closing.code.differs');
const OWN_ONE = new Set(['fx_rates_missing']);

function StepGlyph({ step }: { step: StepView }) {
  if (step.state === 'done') return <DoneCheckGlyph size={16} className="clo-ok" />;
  if (step.state === 'not_needed') return <NotNeededGlyph size={16} className="clo-dim" />;
  return <OpenRingGlyph size={16} className="clo-dim" />;
}

export interface StepTableProps {
  view: PeriodView;
  openStep: string | null;
  onOpen: (stepId: string | null) => void;
  narrow: boolean;
  /** The open step offers both as fields: its line does not say them a second time. */
  plans: boolean;
  /** Who does an open step, by name. */
  planned: (step: StepView) => string;
  render: (step: StepView) => ReactNode;
}

export function StepTable({ view, openStep, onOpen, narrow, planned, plans, render }: StepTableProps) {
  const t = useT();
  const [donePref] = usePref<string>('closing.done_steps');
  const [whoPref] = usePref<string>('closing.show_who');
  const [unfolded, setUnfolded] = useState(false);
  const title = (s: StepView) => t(`closing.step.${s.stepId}`, { date: dayMonth(view.periodEnd) });
  const settled = (s: StepView) => s.state === 'done' || s.state === 'not_needed';
  /** A settled step names who settled it, an open one who does it. */
  const who = (s: StepView): string => (s.state === 'not_needed' && s.by?.kind === 'books' ? '' : settled(s) ? actorName(t, s.by) : planned(s));
  /** Closed to the closing work too: a filed month that still takes closing entries is planned like an open one (D327). */
  const shut = view.lock !== null && !view.lock.takesClosingEntries;
  const edits = (s: StepView): boolean => plans && s.stepId === openStep && !settled(s) && !shut;
  /** The state in words; a difference with its figure. */
  const state = (s: StepView): ReactNode =>
    bankWord(view, s)?.warn === true ? <span className="clo-warn clo-warn--step"><StatusWarnGlyph size={14} />{stateWords(t, view, s)}</span> :
    s.code === 'differs' && typeof s.detail.differenceMinor === 'number' ? <>{differsWord(t, s)} <Difference minor={s.detail.differenceMinor} currency={view.baseCurrency} /></> : stateWords(t, view, s);
  /** The bank's count takes every line of the month; the menu's takes only those that wait for a person. */
  const stateHelp = (s: StepView): ReactNode =>
    s.stepId === 'bank' && s.code === 'lines_open' ? <Tooltip content={t('closing.lines_open_help', { from: dayMonth(view.periodStart), to: dayMonth(view.periodEnd) })}><span>{state(s)}</span></Tooltip> : state(s);
  const doneAt = (s: StepView) => (s.at === null ? null : s.at.slice(0, 10));

  const folds = donePref === 'folded' && view.steps.some(settled) && view.steps.some((s) => !settled(s));
  const rows = folds && !unfolded ? view.steps.filter((s) => !settled(s) || s.stepId === openStep) : view.steps;
  // A column stands while it tells the steps apart: who, once a person or an agent settled one or was named for one; until when, where that is
  // not the day in the head; when done, once a day is known.
  const due = (s: StepView) => (shut || s.dueAt === view.dueAt ? null : s.dueAt);
  const shows: Record<string, boolean> = {
    who: whoPref !== 'hidden' && view.steps.some((s) => (settled(s) ? s.by !== null && s.by.kind !== 'books' : who(s) !== '')),
    due: view.steps.some((s) => due(s) !== null),
    done: view.steps.some((s) => doneAt(s) !== null),
  };
  const allHeads: HeaderColumn<StepView>[] = [
    { key: 'step', label: t('closing.col.step'), kind: 'text', value: title },
    { key: 'state', label: t('closing.col.state'), kind: 'text', value: (s) => stateWords(t, view, s) },
    { key: 'who', label: t('closing.col.who'), kind: 'text', value: who },
    { key: 'due', label: t('closing.col.due'), kind: 'date', value: due },
    { key: 'done', label: t('closing.col.done'), kind: 'date', value: doneAt },
  ];
  const heads = allHeads.filter((h) => shows[h.key] !== false);
  const chosen = useColumnChoice({ id: 'closing-steps', name: t('closing.steps'), columns: heads, rowNames: ['step'], off: narrow });
  // A phone shows no filter, so one set in a wider window must not hide a step there.
  const head = useHeaderFilter(rows, chosen.of(heads), { id: 'closing-steps', clears: chosen.has, sortOnly: narrow });

  const columns: DataTableColumn<StepView>[] = [
    {
      key: 'step',
      header: t('closing.col.step'),
      rowHeader: true,
      render: (s) => (
        <span className="clo-step" data-step={s.stepId} data-state={s.state}>
          <StepGlyph step={s} />
          <span className="visually-hidden">{t(`closing.state.${s.state}`)}</span>
          <span className="clo-step__name">{title(s)}</span>
          {narrow && <span className={s.state === 'open' ? 'clo-step__state' : 'clo-step__state clo-dim'}>{state(s)}</span>}
        </span>
      ),
    },
    // On a phone the state stands below the name, so neither breaks the other's line.
    ...(narrow ? [] : [{ key: 'state', header: t('closing.col.state'), render: (s: StepView) => <span className={s.state === 'open' ? undefined : 'clo-dim'}>{stateHelp(s)}</span> }]),
    ...(narrow
      ? []
      : [
          { key: 'who', header: t('closing.col.who'), render: (s: StepView) => (edits(s) ? '' : who(s)) },
          { key: 'due', header: t('closing.col.due'), render: (s: StepView) => { const day = due(s); return day === null || edits(s) ? '' : <span className={day < view.today ? 'clo-late' : undefined}>{dayMonth(day)}</span>; } },
          { key: 'done', header: t('closing.col.done'), render: (s: StepView) => <span className="clo-dim">{doneAt(s) === null ? '' : dayMonth(doneAt(s) as string)}</span> },
        ].filter((c) => shows[c.key] === true)),
  ];

  const done = view.steps.filter((s) => s.state === 'done').length;
  const not = view.steps.filter((s) => s.state === 'not_needed').length;
  return (
    <div className={narrow ? 'clo-steps clo-steps--narrow' : 'clo-steps'}>
      <DataTable<StepView>
        columns={chosen.of(columns)}
        rows={head.rows}
        rowKey={(s) => s.stepId}
        caption={t('closing.steps')}
        headerFilter={head.view}
        tableId="closing-steps"
        expand={{
          label: title,
          openKey: openStep,
          onOpenChange: onOpen,
          render: (s) => (
            <div className="clo-body" data-body={s.stepId}>
              {narrow && ((shows.who === true && who(s) !== '') || due(s) !== null) && (settled(s) || shut) && (
                <p className="clo-line clo-dim">
                  {[shows.who === true ? who(s) : '', due(s) === null ? '' : t('closing.until', { date: dayMonth(due(s) as string) })].filter((x) => x !== '').join(', ')}
                </p>
              )}
              {render(s)}
            </div>
          ),
        }}
      />
      {folds && (
        <button type="button" className="clo-fold" aria-expanded={unfolded} onClick={() => setUnfolded((x) => !x)}>
          <DoneCheckGlyph size={16} className="clo-ok" />
          <span>{[done > 0 ? t('closing.fold.done', { count: done }) : '', not > 0 ? t('closing.fold.notNeeded', { count: not }) : ''].filter((x) => x !== '').join(', ')}</span>
          <ChevronRightGlyph size={16} className="clo-fold__chev" />
        </button>
      )}
    </div>
  );
}
