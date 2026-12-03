/**
 * D239 pj-te-duration: THE ONE DURATION PARSER, pure (no import), so the engine (`time_log`'s `duration`) and the
 * Studio's capture fields read `1,5`, `1.5`, `1:30` and `90` by exactly the same rule.
 */

/**
 * Parse a duration the way people type it: a bare integer is MINUTES (`90`), a decimal is HOURS (`1,5`,
 * `1.5`), `h:mm` is hours and minutes (`1:30`), and `1h30` / `1h` / `45m` read as written. Answers whole
 * minutes, or null for anything else (never a guess).
 */
export function parseDuration(text: unknown): number | null {
  if (typeof text === 'number') return Number.isInteger(text) && text > 0 ? text : null;
  if (typeof text !== 'string') return null;
  const s = text.trim().toLowerCase().replace(/\s+/g, '');
  if (s === '') return null;
  let m = /^(\d+):([0-5]\d)$/.exec(s);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d+)[.,](\d+)h?$/.exec(s);
  if (m) return Math.round(Number(`${m[1]}.${m[2]}`) * 60);
  m = /^(\d+)h(?:(\d+)(?:m|min)?)?$/.exec(s);
  if (m) return Number(m[1]) * 60 + (m[2] === undefined ? 0 : Number(m[2]));
  m = /^(\d+)(?:m|min)?$/.exec(s);
  if (m) return Number(m[1]);
  return null;
}

