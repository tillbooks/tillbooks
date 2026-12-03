/**
 * Class j (25.11.2026), the shared column rule for grid lists and bars that are not a DataTable.
 *
 * One text column takes the spare width with a real minimum, `minmax(<min>, 1fr)`; every other column is
 * `max-content`. Use it for a hand-built grid list (set it as `grid-template-columns` on the list, or on
 * every row through a CSS variable, so the rows share one template) instead of writing a template by
 * hand. For a one-row bar (a draft bar, a toolbar), use the `.u-fill-bar` class in global.css with
 * `.u-fill` on its one text slot.
 */
export const FILL_MIN_DEFAULT = '16ch';

export function fillColumns(count: number, fillIndex: number, min: string = FILL_MIN_DEFAULT): string {
  if (!Number.isInteger(count) || count < 1) throw new RangeError(`fillColumns: count must be a positive integer, got ${count}`);
  if (!Number.isInteger(fillIndex) || fillIndex < 0 || fillIndex >= count) {
    throw new RangeError(`fillColumns: fillIndex ${fillIndex} is outside 0..${count - 1}`);
  }
  return Array.from({ length: count }, (_, i) => (i === fillIndex ? `minmax(${min}, 1fr)` : 'max-content')).join(' ');
}
