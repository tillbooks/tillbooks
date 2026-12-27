/** An instant as people read it: day and time in Zurich. */

/** `2026-10-02T05:02:00.000Z` -> `02.10.2026, 07:02` (Europe/Zurich, 24h). */
export function formatInstant(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat('de-CH', {
    timeZone: 'Europe/Zurich',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}.${get('month')}.${get('year')}, ${get('hour')}:${get('minute')}`;
}

/** The day of an instant in Zurich, `2026-10-02`: what a date filter compares. */
export function instantDay(iso: string): string {
  const [day, month, year] = formatInstant(iso).split(',')[0]!.split('.');
  return year === undefined ? iso.slice(0, 10) : `${year}-${month}-${day}`;
}
