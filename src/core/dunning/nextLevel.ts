/**
 * The first day the next reminder letter of an invoice may go out («möglich ab» on Offene Posten, US-A16.20).
 *
 * The two gates of a dunning run, asked for their day instead of their yes or no: the level's own days after the due
 * date, and from the second letter on the spacing since the last one was issued (`assignLevels` and `intervalSatisfied`
 * in `./run.ts`; `test/debtors/worklist-reminder.test.mjs` holds the two answers together, run by run). Pure.
 */

import type { DunningLevelConfig } from './config.js';

const plusDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Null after the last level, without a due date, and when the last letter's day is not known: nothing is guessed. */
export function nextReminder(levels: readonly DunningLevelConfig[], level: number, dueDate: string | null, lastOn: string | null): { level: number; from: string } | null {
  const next = levels.find((l) => l.level === level + 1);
  if (next === undefined || dueDate === null) return null;
  const byDue = plusDays(dueDate, next.daysOverdue);
  if (level === 0) return { level: 1, from: byDue };
  if (lastOn === null) return null;
  const bySpacing = plusDays(lastOn, next.minIntervalDays);
  return { level: next.level, from: bySpacing > byDue ? bySpacing : byDue };
}
