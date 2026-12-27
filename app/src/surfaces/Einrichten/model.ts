/**
 * The Einrichten page's model: the shape of `setup_status` as the Studio reads it, and the pure helpers both
 * layouts share. The engine is the one source of what is done (`src/core/onboarding/setupStatus.ts`); this file
 * only picks words by locale and groups the same steps two ways (areas, goals).
 */
import type { Locale } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { paymentTermsRuleOf, termsWords } from '../../lib/paymentTerms';
import { taxedByFlatRate } from '../../../../src/core/vat/flatRate.js';

export interface SetupText {
  readonly 'de-CH': string;
  readonly en: string;
}

/** `locked`: the seat lacks the read the step's evidence needs (critic S1), so it shows neither done nor open. */
export type StepState = 'done' | 'default' | 'open' | 'not_relevant' | 'unavailable' | 'locked';

export interface StepView {
  readonly id: string;
  readonly area: string;
  readonly label: SetupText;
  readonly state: StepState;
  readonly evidence: { count?: number; value?: string; at?: string } | null;
  readonly skipped: boolean;
  readonly needs: readonly string[];
  readonly unlocks: readonly string[];
  readonly kind: 'fields' | 'act' | 'question' | 'link';
  readonly fields: readonly { field: string; label: SetupText; ask: SetupText }[];
  readonly missing: readonly { field: string; label: SetupText; ask: SetupText }[];
  readonly how: { verb: string | null; route: string | null; agent: 'may_do' | 'person_only' };
  readonly note: SetupText | null;
  readonly fromMigration: boolean;
  readonly values: Readonly<Record<string, string>>;
  /** F2: what goes back with the address as `seen`. */
  readonly addressVersion?: string;
}

export interface OutcomeView {
  readonly id: string;
  readonly label: SetupText;
  readonly state: 'ready' | 'missing' | 'unavailable';
  readonly missing: readonly (string | readonly string[])[];
  readonly needs: readonly (string | readonly string[])[];
}

export interface QuestionView {
  readonly key: string;
  readonly label: SetupText;
  readonly answers: readonly { value: string; label: SetupText }[];
  readonly multi: boolean;
  readonly none: SetupText | null;
  readonly value: string;
  readonly state: 'answered' | 'open';
  readonly suggested: { value: string; from: 'betriebsart' | 'areas' } | null;
  readonly agent: 'person_only' | 'proposal' | 'direct';
  readonly parent: { key: string; when: readonly string[] } | null;
  readonly shown: boolean;
}

export interface AskedView {
  readonly taskId: string;
  readonly stepId: string;
  readonly title: string;
  readonly status: string;
  readonly assigneeUserId: string | null;
  readonly createdByUserId: string | null;
  readonly createdAt: string;
}

export interface ProposalView {
  readonly actionId: string;
  readonly key: string;
  readonly value: unknown;
  readonly actor: string;
  readonly createdAt: string;
}

export interface SetupStatusView {
  readonly book: { betriebsart: string | null; betriebsartChosen?: boolean; source: string; mover: boolean; areas: readonly string[]; vatRegistered: boolean };
  readonly outcomes: readonly OutcomeView[];
  readonly areas: readonly { id: string; label: SetupText; done: number; of: number; open: number }[];
  readonly steps: readonly StepView[];
  readonly questions: readonly QuestionView[];
  readonly asked: readonly AskedView[];
  readonly proposals: readonly ProposalView[];
  readonly next: string | null;
  readonly openCount: number;
}

/** The person's words for an engine text. */
export function say(text: SetupText | null | undefined, locale: Locale): string {
  if (text === null || text === undefined) return '';
  return text[locale] ?? text['de-CH'];
}

/** Done or TILL's default: what counts as set up. */
export function isSatisfied(state: StepState): boolean {
  return state === 'done' || state === 'default';
}

/** The steps the page counts (relevant, possible, not set aside). */
export function isCounted(step: StepView): boolean {
  return step.state === 'done' || step.state === 'default' || step.state === 'open';
}

/** The ids an outcome still needs, flat (a "one of" group counts as its first alternative). */
export function missingIds(outcome: OutcomeView): string[] {
  return outcome.missing.map((m) => (typeof m === 'string' ? m : m[0]!)).filter((id) => id !== undefined);
}

/** The label of an answer value of a question (or of a multi list), in the person's words. */
export function answerWords(q: QuestionView, value: unknown, locale: Locale, noneWords: string): string {
  if (typeof value !== 'string' || value === '' || value === 'unanswered') return '';
  if (q.multi) {
    if (value === 'none') return q.none !== null ? say(q.none, locale) : noneWords;
    return value
      .split(',')
      .map((v) => say(q.answers.find((a) => a.value === v)?.label, locale) || v)
      .join(', ');
  }
  return say(q.answers.find((a) => a.value === value)?.label, locale) || value;
}

export const VAT_STEP_IDS: readonly string[] = ['B7', 'B8', 'B9'];

/** An event the page fires after a change, so the menu row and the Übersicht row count again. */
export const SETUP_CHANGED_EVENT = 'till-setup-changed';

export function announceSetupChanged(): void {
  try {
    window.dispatchEvent(new Event(SETUP_CHANGED_EVENT));
  } catch {
    // A page that cannot announce still works; the counts refresh on the next navigation.
  }
}

/** An outcome row of the goals view and exactly the steps it needs. */
export interface GoalGroup {
  readonly outcome: OutcomeView;
  readonly steps: readonly StepView[];
}

/** Whether a step shows in a list at all: relevant and not set aside (a step not possible yet, or not readable, shows dimmed). */
function listed(step: StepView): boolean {
  return !step.skipped && (isCounted(step) || step.state === 'unavailable' || step.state === 'locked');
}

/**
 * The goals view (`setup.hub_layout = goals`, owner pick 02.12.2026): the same steps grouped by outcome. Each
 * outcome holds exactly the steps it needs (every alternative of a "one of" group); a step that serves no outcome
 * goes under "Weitere Schritte", the MWST steps (B7, B8, B9) last. A goal TILL cannot reach yet (`unavailable`,
 * judge r2) is no goal here: it neither sits under "Fehlt noch etwas" nor counts, and its steps go under
 * "Weitere Schritte" unless another goal needs them.
 */
export function groupByGoal(status: SetupStatusView): { goals: GoalGroup[]; rest: StepView[] } {
  const byId = new Map(status.steps.map((s) => [s.id, s]));
  const placed = new Set<string>();
  const goals: GoalGroup[] = status.outcomes.filter((o) => o.state !== 'unavailable').map((o) => {
    const ids = o.needs.flatMap((n) => (typeof n === 'string' ? [n] : [...n]));
    const steps = [...new Set(ids)].map((id) => byId.get(id)).filter((s): s is StepView => s !== undefined && listed(s));
    for (const s of steps) placed.add(s.id);
    return { outcome: o, steps };
  });
  const rest = status.steps.filter((s) => !placed.has(s.id) && listed(s));
  return {
    goals: goals.filter((g) => g.steps.length > 0),
    rest: [...rest.filter((s) => !VAT_STEP_IDS.includes(s.id)), ...rest.filter((s) => VAT_STEP_IDS.includes(s.id))],
  };
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** An ISO date as a person reads it (DD.MM.YYYY). */
function dateWords(iso: string): string {
  return bookDayOf(iso).split('-').reverse().join('.');
}

/**
 * What the books show for a step, the way a person says it ("Kalenderjahr", "KMU-Kontenplan", "30 Tage",
 * "3 Kontakte", "R-2026-0001", "3 Stufen"). Done and TILL's default share one glyph, so the value carries the
 * difference; a default without a named value says nothing rather than "Standard" again and again.
 */
export function valueWords(step: StepView, t: Translate): string {
  const e = step.evidence;
  const n = e?.count;
  const v = e?.value;
  switch (step.id) {
    case 'B1':
      if (v === undefined) return '';
      return v === '01-01' || v === '1' ? t('einrichten.value.calendarYear') : t('einrichten.value.fromDay', { day: v.split('-').reverse().join('.') });
    case 'B3':
      if (v === 'kmu') return t('einrichten.value.kmu');
      return n !== undefined ? t('einrichten.value.accounts', { n }) : '';
    case 'V1':
      return n === undefined ? '' : t(n === 1 ? 'einrichten.value.contactsOne' : 'einrichten.value.contactsMany', { n });
    case 'V5':
      return step.state === 'default' || n === 1 ? t('einrichten.value.template') : n !== undefined ? t('einrichten.value.templates', { n }) : '';
    case 'V7':
      return n === undefined ? '' : v === undefined ? t('einrichten.value.days', { n }) : termsWords(t, n, paymentTermsRuleOf(v));
    case 'V10':
      // No quote written yet: TILL's default is what a quote goes out with, the standard template (hub judge r3: a
      // check with no value beside it said nothing).
      if (step.state === 'default') return t('einrichten.value.template');
      break;
    case 'V9':
      return n === undefined ? '' : t('einrichten.value.levels', { n });
    case 'Z1':
      return n === undefined ? '' : t(n === 1 ? 'einrichten.value.bankOne' : 'einrichten.value.bankMany', { n });
    case 'B5':
    case 'M6':
      return v !== undefined ? t('einrichten.value.openingYear', { year: v }) : '';
    case 'B7':
      return v === 'registered' ? t('einrichten.evidence.vatRegistered') : '';
    case 'B8':
      return v === 'effektiv' ? t('einrichten.value.vatEffektiv') : taxedByFlatRate(v) ? t('einrichten.value.vatSaldo') : (v ?? '');
    default:
      break;
  }
  if (e === null) return '';
  if (typeof v === 'string') return v;
  if (typeof e.at === 'string') return t('einrichten.value.lastAt', { date: dateWords(e.at) });
  if (typeof n === 'number') return t('einrichten.evidence.count', { n });
  return '';
}

/**
 * What an open step makes possible: the first outcome it unlocks that is not ready yet, and how many more
 * ("→ QR-Rechnung stellen +1"). Null for a step that is not open or unlocks nothing still missing.
 */
export function unlockCue(step: StepView, outcomes: readonly OutcomeView[]): { first: OutcomeView; more: number } | null {
  if (step.state !== 'open') return null;
  const waiting = step.unlocks.map((id) => outcomes.find((o) => o.id === id)).filter((o): o is OutcomeView => o !== undefined && o.state !== 'ready');
  const first = waiting[0];
  return first === undefined ? null : { first, more: waiting.length - 1 };
}
