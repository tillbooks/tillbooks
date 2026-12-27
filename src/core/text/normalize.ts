/**
 * `String.normalize` in time that grows with the text (D361, docs/planning/security-search-cost-design.md). Pure and
 * browser-safe, no import.
 *
 * Unicode sorts the marks that stand on one letter (accents kept apart), and the engine does it in time that grows with
 * the SQUARE of their number: 20,000 marks in a row take 0.3 s, 200,000 take 19 s, and a list that folds such a name in
 * each row stands still for minutes. No writing puts more than 30 on a letter (UAX 15 names that bound for a text that
 * can be read as a stream), so a longer run is cut every 30 marks and the pieces are composed one after the other. Every
 * other text gets exactly what `normalize` gives. The engine calls `normalize` nowhere else
 * (`test/search/normalize.test.mjs`).
 */
// Four signs (two of Thai and Lao, two of Japanese) are no marks themselves, but NFKC and NFKD read them as such. The test
// counts them over all of Unicode.
const LONG_RUN = /[\p{M}\u0e33\u0eb3\uff9e\uff9f]{31}/u;
const CUT = /[\p{M}\u0e33\u0eb3\uff9e\uff9f]{30}(?=[\p{M}\u0e33\u0eb3\uff9e\uff9f])/gu;

export function normalizeText(text: string, form: 'NFC' | 'NFD' | 'NFKC' | 'NFKD'): string {
  if (!LONG_RUN.test(text)) return text.normalize(form);
  let out = '';
  let from = 0;
  for (const run of text.matchAll(CUT)) {
    const to = run.index + run[0].length;
    out += text.slice(from, to).normalize(form);
    from = to;
  }
  return out + text.slice(from).normalize(form);
}
