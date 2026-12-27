/**
 * D281 V2: when a member was last active, in the words the person chose (`admin.last_seen_format`). `relative`: the
 * mockup's «jetzt», «vor 5 Min.», «vor 6 Std.», «gestern 17:40», then the date. `date`: always date and time. Pure, so
 * the roster, its head filter and the tests read one answer.
 */
export type LastSeenFormat = 'relative' | 'date';

type T = (key: string, params?: Record<string, string | number>) => string;

const pad = (n: number): string => String(n).padStart(2, '0');

function dayOf(d: Date): string {
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}

function timeOf(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatLastSeen(iso: string | null | undefined, format: LastSeenFormat, now: Date, t: T): string {
  if (iso === null || iso === undefined || iso === '') return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  if (format === 'date') return `${dayOf(at)} ${timeOf(at)}`;
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60000);
  if (minutes < 1) return t('members.lastSeen.now');
  if (minutes < 60) return t('members.lastSeen.minutes', { count: minutes });
  const sameDay = dayOf(at) === dayOf(now);
  if (sameDay) return t('members.lastSeen.hours', { count: Math.floor(minutes / 60) });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayOf(at) === dayOf(yesterday)) return t('members.lastSeen.yesterday', { time: timeOf(at) });
  return dayOf(at);
}
