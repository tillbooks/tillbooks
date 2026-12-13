/**
 * D271 (owner's pick B "Zwei Stapel", 12.12.2026, with his correction "two receipt marks"): what the receipt column
 * says about one bank line, read off data the Studio already holds. No engine field is added:
 *
 *  - `attached`: the receipts linked to the line now (the engine's `receiptCount`);
 *  - `coming`: the files a pending Vorschlag attaches when it is confirmed (its payload's `attach:[{fileId}]`, as
 *    `list_drafted_actions` lists it, `lookups.vorschlaege`);
 *  - `candidates`: the captured receipts that fit the line (`belegCandidates`, A41.1);
 *  - `missing`: the line needs a receipt and has none (`receiptMissing` below).
 *
 * Two marks, one ink: a solid paperclip with a number (`has`: so many Belege belong to the line), a dashed one with no
 * number (`candidate` or `missing`: none attached yet), and nothing (`none`) where the line needs none.
 */

export type ReceiptState =
  | { kind: 'has'; attached: number; coming: number }
  | { kind: 'candidate'; found: number }
  | { kind: 'missing' }
  | { kind: 'none' };

/** The file ids a Vorschlag's payload attaches on confirming (`attach:[{fileId}]`), unique, in their order. */
export function attachIdsOf(payload: Readonly<Record<string, unknown>> | null | undefined): string[] {
  const raw = payload?.['attach'];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw as unknown[]) {
    const id = typeof item === 'object' && item !== null ? (item as { fileId?: unknown }).fileId : undefined;
    if (typeof id === 'string' && id !== '' && !out.includes(id)) out.push(id);
  }
  return out;
}

export interface ReceiptFacts {
  attached: number;
  coming: number;
  candidates: number;
  missing: boolean;
}

/** The one rule of the column: a number when Belege belong to the line, a dashed clip when none is attached yet. */
export function receiptStateOf(f: ReceiptFacts): ReceiptState {
  const attached = Math.max(0, f.attached);
  const coming = Math.max(0, f.coming);
  if (attached + coming > 0) return { kind: 'has', attached, coming };
  if (f.candidates > 0) return { kind: 'candidate', found: f.candidates };
  if (f.missing) return { kind: 'missing' };
  return { kind: 'none' };
}

/**
 * Does the line miss a receipt (the dashed clip without a candidate)? A BOOKED line: the engine's `needsReceipt`. An
 * OPEN line: it is in «Brauchen dich» and money went out (amount below zero); an inflow or a «Bereit» line shows no
 * mark (the mockup). Attached receipts, the Vorschlag's files and a candidate come first (`receiptStateOf`).
 */
export function receiptMissing(f: { state: string; needsReceipt: boolean; needsYou: boolean; amountMinor: number | null }): boolean {
  // Whenever the engine says so it stands (today it says so on booked lines only).
  if (f.needsReceipt) return true;
  if (f.state !== 'open') return false;
  return f.needsYou && f.amountMinor !== null && f.amountMinor < 0;
}
