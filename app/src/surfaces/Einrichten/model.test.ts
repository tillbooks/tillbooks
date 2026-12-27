import { describe, expect, it } from 'vitest';

import { groupByGoal, isCounted, missingIds, unlockCue, valueWords, type OutcomeView, type SetupStatusView, type StepView } from './model';

const text = (s: string) => ({ 'de-CH': s, en: s });

function step(id: string, state: StepView['state'], over: Partial<StepView> = {}): StepView {
  return {
    id,
    area: 'firma',
    label: text(id),
    state,
    evidence: null,
    skipped: false,
    needs: [],
    unlocks: [],
    kind: 'link',
    fields: [],
    missing: [],
    how: { verb: null, route: null, agent: 'may_do' },
    note: null,
    fromMigration: false,
    values: {},
    ...over,
  };
}

function outcome(id: string, state: OutcomeView['state'], needs: OutcomeView['needs'], missing: OutcomeView['missing'] = []): OutcomeView {
  return { id, label: text(id), state, needs, missing };
}

function status(steps: StepView[], outcomes: OutcomeView[]): SetupStatusView {
  return {
    book: { betriebsart: null, source: 'fresh', mover: false, areas: [], vatRegistered: false },
    outcomes,
    areas: [],
    steps,
    questions: [],
    asked: [],
    proposals: [],
    next: null,
    openCount: 0,
  };
}

describe('the goals view groups the same steps by outcome (setup.hub_layout = goals)', () => {
  const steps = [
    step('F1', 'default'),
    step('F2', 'open'),
    step('F3', 'done'),
    step('Z1', 'open', { area: 'bank' }),
    step('Z2', 'open', { area: 'bank' }),
    step('B7', 'open', { area: 'buchhaltung' }),
    step('B9', 'not_relevant', { area: 'buchhaltung' }),
    step('S1', 'open', { area: 'sicherheit' }),
    step('V8', 'unavailable', { area: 'verkauf' }),
    step('X9', 'open', { skipped: true, state: 'not_relevant' }),
  ];
  const outcomes = [
    outcome('invoice', 'missing', ['F1', 'F2', ['Z1', 'Z2']], ['F2', ['Z1', 'Z2']]),
    outcome('ebill', 'unavailable', ['F3', 'V8']),
    outcome('nothing_listed', 'ready', ['B9']),
  ];
  const { goals, rest } = groupByGoal(status(steps, outcomes));

  it('gives each outcome exactly the listed steps it needs, every alternative of a one-of group included', () => {
    expect(goals.map((g) => [g.outcome.id, g.steps.map((s) => s.id)])).toEqual([
      ['invoice', ['F1', 'F2', 'Z1', 'Z2']],
    ]);
  });

  it('keeps a goal TILL cannot reach yet out of the goals; its steps wait under Weitere Schritte', () => {
    expect(goals.some((g) => g.outcome.id === 'ebill')).toBe(false);
    expect(rest.map((s) => s.id)).toContain('V8');
  });

  it('drops an outcome with no listed step, and never lists a step that is not relevant or set aside', () => {
    expect(goals.some((g) => g.outcome.id === 'nothing_listed')).toBe(false);
    const every = [...goals.flatMap((g) => g.steps), ...rest].map((s) => s.id);
    expect(every).not.toContain('B9');
    expect(every).not.toContain('X9');
  });

  it('puts the steps that serve no outcome under Weitere Schritte, the MWST steps last', () => {
    expect(rest.map((s) => s.id)).toEqual(['F3', 'S1', 'V8', 'B7']);
  });

  it('reads an outcome missing a one-of group as its first alternative', () => {
    expect(missingIds(outcomes[0]!)).toEqual(['F2', 'Z1']);
  });

  it('counts only steps that are relevant and possible', () => {
    expect(steps.filter(isCounted).map((s) => s.id)).toEqual(['F1', 'F2', 'F3', 'Z1', 'Z2', 'B7', 'S1']);
  });
});

describe('valueWords and unlockCue', () => {
  const t = (key: string, params?: Record<string, string | number>) => key + (params ? JSON.stringify(params) : '');

  it('names a value a person reads, not a raw key', () => {
    expect(valueWords(step('B1', 'done', { evidence: { value: '01-01' } }), t)).toBe('einrichten.value.calendarYear');
    expect(valueWords(step('B1', 'done', { evidence: { value: '07-01' } }), t)).toBe('einrichten.value.fromDay{"day":"01.07"}');
    expect(valueWords(step('B3', 'default', { evidence: { value: 'kmu' } }), t)).toBe('einrichten.value.kmu');
    expect(valueWords(step('V1', 'done', { evidence: { count: 1 } }), t)).toBe('einrichten.value.contactsOne{"n":1}');
    expect(valueWords(step('Z1', 'done', { evidence: { count: 2 } }), t)).toBe('einrichten.value.bankMany{"n":2}');
    expect(valueWords(step('B8', 'done', { evidence: { value: 'effektiv' } }), t)).toBe('einrichten.value.vatEffektiv');
    expect(valueWords(step('F2', 'open'), t)).toBe('');
    // A00 §12: 30 days from the month end are never called 30 days.
    expect(valueWords(step('V7', 'done', { evidence: { count: 30 } }), t)).toBe('einrichten.value.days{"n":30}');
    expect(valueWords(step('V7', 'done', { evidence: { count: 30, value: 'month_end_days' } }), t)).toBe('terms.words.month_end_days{"days":30}');
    // Offerten on a blank book: the default names what a quote goes out with, never a bare check.
    expect(valueWords(step('V10', 'default'), t)).toBe('einrichten.value.template');
  });

  it('cues only an open step, with the first outcome still missing and how many more', () => {
    const outcomes = [outcome('invoice', 'missing', ['F2']), outcome('backup', 'ready', ['S1']), outcome('ebill', 'missing', ['F2'])];
    const cue = unlockCue(step('F2', 'open', { unlocks: ['backup', 'invoice', 'ebill'] }), outcomes);
    expect(cue?.first.id).toBe('invoice');
    expect(cue?.more).toBe(1);
    expect(unlockCue(step('F2', 'done', { unlocks: ['invoice'] }), outcomes)).toBeNull();
    expect(unlockCue(step('F2', 'open', { unlocks: ['backup'] }), outcomes)).toBeNull();
  });
});
