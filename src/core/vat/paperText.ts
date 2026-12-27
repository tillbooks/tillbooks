/**
 * A05 US-A05.6 (`vat-text`): a company's OWN sentence for a code without tax, per language of the paper. It stands on the
 * document where TILL's own words stand (`../sales/sheet/words.ts`), and only there: it moves no figure and no Ziffer. A
 * language without a sentence keeps TILL's words, so a book that never writes one prints what it printed.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';

export const PAPER_TEXT_LANGUAGES = ['de', 'fr', 'it', 'en'] as const;
export type PaperTextLanguage = (typeof PAPER_TEXT_LANGUAGES)[number];
export type PaperText = Partial<Record<PaperTextLanguage, string>>;

/** Two lines of the totals block on the sheet. */
export const PAPER_TEXT_MAX = 160;

/** Only a code without tax has a reason to state. */
export const PAPER_TEXT_KINDS: ReadonlySet<string> = new Set(['zero', 'exempt']);

export function readPaperText(stored: string | null): PaperText {
  return stored === null ? {} : (JSON.parse(stored) as PaperText);
}

/**
 * The stored value after a save. Absent keeps what stands (on a code without tax), `null` clears every language, an object writes the languages it
 * names (an empty sentence clears that one) and keeps the others.
 */
export function nextPaperText(stored: string | null, input: unknown, kind: string): { ok: true; value: string | null } | Err {
  // A code that now charges tax has no reason to state: what stood there goes with the change.
  if (input === undefined) return { ok: true, value: PAPER_TEXT_KINDS.has(kind) ? stored : null };
  if (input === null) return { ok: true, value: null };
  if (typeof input !== 'object' || Array.isArray(input)) return err('invalid_input', { field: 'paperText' });
  const next: PaperText = { ...readPaperText(stored) };
  for (const [language, text] of Object.entries(input)) {
    if (!(PAPER_TEXT_LANGUAGES as readonly string[]).includes(language)) return err('invalid_input', { field: 'paperText', language, allowed: [...PAPER_TEXT_LANGUAGES] });
    if (text !== null && typeof text !== 'string') return err('invalid_input', { field: 'paperText', language });
    // Control and format characters and the blank letters (Hangul fillers, the empty Braille cell) print nothing or a box, so they are no sentence.
    const clean = (text ?? '').replace(/\s+/g, ' ').replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, '').replace(/ +/g, ' ').trim();
    if (clean.length > PAPER_TEXT_MAX) return err('invalid_input', { field: 'paperText', language, reason: 'too_long', max: PAPER_TEXT_MAX });
    if (clean === '') delete next[language as PaperTextLanguage];
    else next[language as PaperTextLanguage] = clean;
  }
  if (Object.keys(next).length === 0) return { ok: true, value: null };
  if (!PAPER_TEXT_KINDS.has(kind)) return err('invalid_input', { field: 'paperText', reason: 'code_charges_tax', kind });
  return { ok: true, value: JSON.stringify(next) };
}

/** The own sentence for a code in the language of the paper (`de-CH` reads `de`), else null. */
export function paperTextOf(ctx: WorkspaceContext, code: string, locale: string): string | null {
  const row = ctx.store.db.prepare('SELECT paper_text AS text FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, code) as { text: string | null } | undefined;
  return readPaperText(row?.text ?? null)[locale.slice(0, 2) as PaperTextLanguage] ?? null;
}
