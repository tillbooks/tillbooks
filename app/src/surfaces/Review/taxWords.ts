import type { ReviewEntry } from './model';

/** "Vorsteuer 8.1 %" for a line's code, from the code's kind and the rate the engine named; nothing without one. */
export function displayRateWords(t: (key: string, params?: Record<string, string | number>) => string, code: string | null, known: ReviewEntry['taxCodes']): string {
  if (code === null || code === '') return '';
  const c = known.find((x) => x.code === code);
  if (c === undefined || c.kind === null) return code;
  const kind = t(`taxCode.kind.${c.kind}`);
  return c.rateBp > 0 ? t('taxCode.rated', { kind, rate: (c.rateBp / 100).toFixed(1) }) : kind;
}
