/**
 * D239 pj-te-week: the week as a grid. Projects are rows, the seven days are columns, each cell the minutes the
 * person logged on that project that day (their work day, `workDay`, the book's Swiss day). An empty cell takes a
 * duration (`1,5`, `1:30`, `90`) and logs it through `time_log` on Enter or when it loses focus; a filled cell
 * is changed in the list, where the entry lives. No grid-only verb exists: the grid reads `time_list` and writes
 * `time_log` (spec US-B01.22).
 */
import { useMemo, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { Select } from '../../components/Select';
import { parseDuration } from '../../../../src/core/time/duration.js';
import { formatMinutes, type TimeEntry } from './model';
import type { Ref } from './EntryForm';

/** The Monday of the week holding `day` (`YYYY-MM-DD`). */
export function mondayOf(day: string): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - (dow - 1));
  return d.toISOString().slice(0, 10);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export interface WeekGridProps {
  entries: readonly TimeEntry[];
  me: string;
  projects: readonly Ref[];
  canWrite: boolean;
  saving: boolean;
  initialMonday: string;
  onLog: (projectId: string, day: string, minutes: number) => void;
}

export function WeekGrid({ entries, me, projects, canWrite, saving, initialMonday, onLog }: WeekGridProps) {
  const t = useT();
  const [monday, setMonday] = useState(initialMonday);
  const [extra, setExtra] = useState<string[]>([]);
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(monday, i)), [monday]);
  const label = useMemo(() => new Map(projects.map((p) => [p.id, p.label])), [projects]);

  const mine = entries.filter((e) => e.userId === me && e.minutes !== null && e.workDay >= days[0]! && e.workDay <= days[6]!);
  const rows = [...new Set([...mine.map((e) => e.projectId), ...extra])];
  const sum = (projectId: string | null, day: string | null) =>
    mine.filter((e) => (projectId === null || e.projectId === projectId) && (day === null || e.workDay === day)).reduce((s, e) => s + (e.minutes ?? 0), 0);

  return (
    <div className="time-week">
      <div className="time-week-nav">
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setMonday(addDays(monday, -7))}>
          {t('time.week.prev')}
        </button>
        <span className="time-week-range">
          {formatDate(days[0]!)} – {formatDate(days[6]!)}
        </span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setMonday(addDays(monday, 7))}>
          {t('time.week.next')}
        </button>
      </div>
      <table className="time-week-grid">
        <caption className="visually-hidden">{t('time.week.caption')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('time.col.project')}</th>
            {days.map((day) => (
              <th key={day} scope="col" className="t-num">
                {formatDate(day)}
              </th>
            ))}
            <th scope="col" className="t-num">
              {t('time.week.total')}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((projectId) => (
            <tr key={projectId}>
              <th scope="row">{label.get(projectId) ?? projectId}</th>
              {days.map((day) => {
                const minutes = sum(projectId, day);
                const name = t('time.week.cell', { project: label.get(projectId) ?? projectId, day: formatDate(day) });
                return (
                  <td key={day} className="t-num">
                    {minutes > 0 || !canWrite ? (
                      minutes > 0 ? formatMinutes(minutes) : ''
                    ) : (
                      <input
                        className="field time-week-cell"
                        type="text"
                        inputMode="decimal"
                        aria-label={name}
                        disabled={saving}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                        onBlur={(e) => {
                          const value = e.target.value;
                          if (value.trim() === '') return;
                          const parsed = parseDuration(value);
                          if (parsed === null) return;
                          e.target.value = '';
                          onLog(projectId, day, parsed);
                        }}
                      />
                    )}
                  </td>
                );
              })}
              <td className="t-num">{formatMinutes(sum(projectId, null))}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">{t('time.week.total')}</th>
            {days.map((day) => (
              <td key={day} className="t-num">
                {formatMinutes(sum(null, day))}
              </td>
            ))}
            <td className="t-num">{formatMinutes(sum(null, null))}</td>
          </tr>
        </tfoot>
      </table>
      {canWrite && (
        <div className="time-field">
          <span>{t('time.week.add')}</span>
          <Select
            value=""
            onChange={(val) => {
              if (val !== '' && !rows.includes(val)) setExtra([...extra, val]);
            }}
            options={[
              { value: '', label: t('time.field.projectPlaceholder') },
              ...projects.filter((p) => !rows.includes(p.id)).map((p) => ({ value: p.id, label: p.label })),
            ]}
            ariaLabel={t('time.week.add')}
          />
        </div>
      )}
    </div>
  );
}
