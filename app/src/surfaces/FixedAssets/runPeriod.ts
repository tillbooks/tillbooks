/**
 * The period of a depreciation run as the Studio picks it (D241 an-run-yearly): a month, a quarter or a business year.
 * Shared by the run in the register, the private share and the list of runs. `start` is the first day of the company's
 * business year (`MM-DD`): a year is named after it, «2026» or «2026/27», as the engine names it (`askedRunPeriod`).
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useCalendarFormat } from '../../lib/format';
import { fiscalYearStartFor } from '../../../../src/core/reports/statementPeriod.js';
import { yearName } from '../Reports/model';

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const QUARTER_RE = /^(\d{4})-Q([1-4])$/;
const YEAR_RE = /^(\d{4})(?:\/\d{2})?$/;

export type RunFrequency = 'month' | 'quarter' | 'year';
export const RUN_FREQUENCIES: readonly RunFrequency[] = ['month', 'quarter', 'year'];

/** The first day of the company's business year, null until it is read. */
export function useFiscalYearStart(workspaceId: string): string | null {
  const client = useClient();
  const [start, setStart] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void client.call('get_company_profile', { workspaceId }).then(({ body }) => {
      const read = isErr(body) ? undefined : (body as unknown as { profile?: { fiscalYearStart?: string } }).profile?.fiscalYearStart;
      if (live) setStart(typeof read === 'string' && read !== '' ? read : '01-01');
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return start;
}

/** The frequencies a run can have here: a business year from the middle of a month is met by no quarter and no year. */
export function frequenciesOf(start: string): readonly RunFrequency[] {
  return start.endsWith('-01') ? RUN_FREQUENCIES : ['month'];
}

/** Does the business year end within this quarter? Then its months are run one by one. */
function isSplit(quarter: number, start: string): boolean {
  const first = Number(start.slice(0, 2));
  return first > quarter * 3 - 2 && first <= quarter * 3;
}

/** The quarters of a calendar year that can be run. */
export const quartersOf = (start: string): number[] => [1, 2, 3, 4].filter((q) => !isSplit(q, start));

/** The setting value of `assets.run_frequency` as a frequency; anything else is the month. */
export function frequencyOf(value: unknown): RunFrequency {
  if (value === 'yearly' || value === 'year') return 'year';
  if (value === 'quarterly' || value === 'quarter') return 'quarter';
  return 'month';
}

/** Is it a run period the engine takes here (`YYYY-MM`, `YYYY-Qn`, `YYYY` or `YYYY/YY`)? */
export function isRunPeriod(p: string, start: string): boolean {
  if (PERIOD_RE.test(p)) return true;
  if (!start.endsWith('-01')) return false;
  const q = QUARTER_RE.exec(p);
  return q === null ? YEAR_RE.test(p) && yearName(Number(p.slice(0, 4)), start) === p : !isSplit(Number(q[2]), start);
}

export function frequencyOfPeriod(p: string): RunFrequency {
  return PERIOD_RE.test(p) ? 'month' : QUARTER_RE.test(p) ? 'quarter' : 'year';
}

/** The run period of `frequency` that holds `month` (`YYYY-MM`), or the month itself where none can be run. */
export function periodHolding(frequency: RunFrequency, month: string, start: string): string {
  if (!frequenciesOf(start).includes(frequency)) return month;
  if (frequency === 'year') return yearName(Number(fiscalYearStartFor(`${month}-01`, start).slice(0, 4)), start);
  const quarter = Math.floor((Number(month.slice(5, 7)) - 1) / 3) + 1;
  return frequency === 'quarter' && !isSplit(quarter, start) ? `${month.slice(0, 4)}-Q${quarter}` : month;
}

/** The last month a period covers. */
export function lastMonthOf(p: string, start: string): string {
  const q = QUARTER_RE.exec(p);
  if (q !== null) return `${q[1]}-${String(Number(q[2]) * 3).padStart(2, '0')}`;
  if (!YEAR_RE.test(p)) return p;
  const first = Number(start.slice(0, 2));
  return first === 1 ? `${p}-12` : `${Number(p.slice(0, 4)) + 1}-${String(first - 1).padStart(2, '0')}`;
}

/** The periods to pick from: ten years back to two ahead, newest first. */
export function runPeriods(frequency: RunFrequency, year: number, start: string): string[] {
  const out: string[] = [];
  for (let y = year + 2; y >= year - 10; y -= 1) {
    if (frequency === 'year') out.push(yearName(y, start));
    else if (frequency === 'quarter') for (const q of quartersOf(start).reverse()) out.push(`${y}-Q${q}`);
    else for (let m = 12; m >= 1; m -= 1) out.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  return out;
}

/** The period of another frequency that ends where this one does, or the last one before it that can be run. */
export function switchedTo(frequency: RunFrequency, p: string, start: string): string {
  const month = lastMonthOf(p, start);
  const held = periodHolding(frequency, month, start);
  if (frequencyOfPeriod(held) === frequency) return held;
  return runPeriods(frequency, Number(month.slice(0, 4)), start).find((other) => lastMonthOf(other, start) <= month) ?? held;
}

/** «Dezember 2026», «4. Quartal 2026», «2026», «2026/27». */
export function useRunPeriodLabel(): (p: string) => string {
  const t = useT();
  const cal = useCalendarFormat();
  return useCallback(
    (p: string) => {
      if (PERIOD_RE.test(p)) return cal.month(p);
      const q = QUARTER_RE.exec(p);
      return q === null ? p : t('assets.depreciationRun.quarterLabel', { q: q[2] ?? '', year: q[1] ?? '' });
    },
    [cal, t],
  );
}
