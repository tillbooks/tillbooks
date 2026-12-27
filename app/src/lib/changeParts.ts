/**
 * J06 §12: the parts a stock valuation's change is made of beside the goods, as the engine names them, each with its
 * reason in both languages. Read here for the valuation screens and the approval card, never worked out.
 */
export interface ChangePart {
  amountRappen: number;
  booked: boolean;
  text: { 'de-CH': string; en: string };
}

/** The parts of a run's change; anything this Studio cannot read is left out, never guessed. */
export function changePartsOf(run: unknown): ChangePart[] {
  const raw = run !== null && typeof run === 'object' ? (run as { changeParts?: unknown }).changeParts : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is ChangePart => typeof p?.amountRappen === 'number' && typeof p?.text?.['de-CH'] === 'string' && typeof p?.text?.en === 'string');
}
