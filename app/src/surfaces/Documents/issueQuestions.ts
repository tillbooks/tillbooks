/** What the engine asks before an invoice goes out (`issueChecks.ts`), in words: the same for a refusal, a preview and a warning. */
import { formatDate, type useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { amountText } from './page/figures';

type T = ReturnType<typeof useT>;
export type IssueQuestion = Record<string, unknown> & { code: string };

const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

const WORDS: Record<string, (t: T, q: IssueQuestion) => string[]> = {
  due_before_issue: (t, q) => [t('invoice.issue.ask.due_before_issue', { due: formatDate(String(q.dueDate)), issue: formatDate(String(q.issueDate)) })],
  supply_date_far: (t, q) => list(q.dates).map((d) => t(d.position === null ? 'invoice.issue.ask.supply_date_far' : 'invoice.issue.ask.supply_date_far_line', { n: Number(d.position ?? 0), date: formatDate(String(d.date)) })),
  possible_duplicate: (t, q) => [t('invoice.issue.ask.possible_duplicate', { reference: String(q.reference), numbers: list(q.documents).map((d) => String(d.number ?? '')).join(', ') })],
  reference_missing: (t) => [t('invoice.issue.ask.reference_missing')],
  cost_centre_missing: (t, q) => [t('invoice.issue.ask.cost_centre_missing', { n: (Array.isArray(q.positions) ? q.positions : []).join(', ') })],
  price_change_unexplained: (t, q) => list(q.lines).map((l) => t('invoice.issue.ask.price_change_unexplained', { n: Number(l.position), after: amountText(Number(l.unitPriceMinor)), before: amountText(Number(l.firstPriceMinor)) })),
};

/** One sentence each. A code that is no question of the issue says nothing here. */
export const questionWords = (t: T, questions: readonly IssueQuestion[]): string[] => questions.flatMap((q) => (Object.hasOwn(WORDS, q.code) ? (WORDS[q.code] as (typeof WORDS)[string])(t, q) : []));

/** The questions a refusal names: its own, or those beside a deviation from the order. */
export const questionsOf = (error: Err): IssueQuestion[] => list(error.questions ?? error.alsoAsked).filter((q): q is IssueQuestion => typeof q.code === 'string');

/** Whether a reason passes this refusal: the engine names it in `overrideWith`, and not while the company refuses a question. */
export function takesReason(error: Err | null): boolean {
  if (error === null) return false;
  if (error.error === 'order_line_differs') return error.overrideWith === 'overrideReason' || error.alsoAsked === undefined;
  return error.overrideWith === 'overrideReason' && Object.hasOwn(WORDS, error.error);
}
