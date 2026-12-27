/** A real calendar day as `YYYY-MM-DD`: the only form an entry's last day (`until`) is taken in (US-M01.48). */
export function isCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const at = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === v;
}

/**
 * The last real day at or before a stored `YYYY-MM-DD` text, or null when it has not even that form. Until 25.12.2026 some
 * verbs took any text of this form (`2026-02-30`), so an older book can hold one. Days compare as text, and no real day
 * lies between the two, so whatever was read up to the stored text is what stands up to this day.
 */
export function lastRealDay(v: string): string | null {
  if (isCalendarDate(v)) return v;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m === null) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const monthEnd = month < 1 ? [year, 0] : month > 12 ? [year, 12] : day < 1 ? [year, month - 1] : [year, month];
  const at = new Date(0);
  at.setUTCFullYear(monthEnd[0] as number, monthEnd[1] as number, 0);
  return at.toISOString().slice(0, 10);
}
