/**
 * What a form says about a field of a STORED record. An empty field that had a value is an answer, «nothing here any
 * more», and is sent as null: left out, the engine keeps the old value and the page says «saved». A field that had
 * none is left out, so a value the page was never given (a right it lacks, an older answer) is not cleared by it.
 */
export function orEmptied<T extends string | number>(now: T | null | undefined, stored: unknown): T | null | undefined {
  if (now !== null && now !== undefined && now !== '') return now;
  return stored === null || stored === undefined || stored === '' ? undefined : null;
}
