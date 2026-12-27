/**
 * THE VAT A DOCUMENT STATES: base and tax per rate and reason, for its paper and its snapshot (A11 US-A11.7, A13).
 *
 * The figures are never worked out for the paper. They are the ones the books hold: an issued document reads what its
 * own entry stamped (`postedVatTraces`), a draft what the poster's own calculation would stamp (`plannedVatTraces` in
 * `./invoice.ts`, `creditNoteVatTraces` in `./creditNote.ts`). Both go through `vatRowsOf`, which only groups. So the
 * paper, the ledger and the VAT return say one figure per rate, also where a Gutschrift closes a rate to the Rappen.
 * MWSTG Art. 26 Abs. 2 lit. f: https://www.fedlex.admin.ch/eli/cc/2009/615/de#art_26
 */
import type { WorkspaceContext } from '../context.js';
import { computeLineTax } from '../vat/applyVat.js';
import { PAPER_TEXT_LANGUAGES, PAPER_TEXT_KINDS, paperTextOf } from '../vat/paperText.js';
import { listTaxCodes } from '../vat/taxCodes.js';
import type { Result } from '../result.js';
import { sheetWords } from './sheet/words.js';
import type { SheetLocale } from './sheet/model.js';

/**
 * `export`, `abroad`, `exempt`: the seeded codes for Art. 23, Art. 7 and 8, Art. 21, said in the document's language.
 * `zero`: any other code without tax; what it is only its own name says (the Meldeverfahren of Art. 38 on form line 225,
 * Art. 107 on 220, ...). `none`: no code.
 */
export type VatKind = 'output' | 'export' | 'abroad' | 'exempt' | 'zero' | 'none';

export interface VatRow {
  kind: VatKind;
  rateBp: number;
  /** The company's own sentence for a code without tax (A05 US-A05.6), else the own name of a `zero` code, else null. */
  reason: string | null;
  netMinor: number;
  taxMinor: number;
}

/** What one leg stamps on the ledger, in the document's currency and with the document's own sign. */
export interface VatTraceRow {
  taxCode: string | null;
  supplyDate: string | null;
  baseMinor: number;
  taxMinor: number;
}

/**
 * What a tax code says on paper. One rule for the lines, the totals, a draft and an issued document. `ownWords` is the
 * language of the paper whose own sentence stands there (A05 US-A05.6); null asks for TILL's words alone.
 */
export function vatStatementOf(ctx: WorkspaceContext, taxCode: string | null, supplyDate: string | null, ownWords: string | null = null): { kind: VatKind; rateBp: number; reason: string | null } {
  const r = computeLineTax(ctx, { amountMinor: 0, amountIsGross: false, taxCode, supplyDate });
  if (!r.ok || taxCode === null || r.kind === 'none') return { kind: 'none', rateBp: 0, reason: null };
  if (r.kind !== 'zero' && r.kind !== 'exempt') return { kind: 'output', rateBp: r.rateBp as number, reason: null };
  const seeded: Readonly<Record<string, VatKind>> = { 'EXPORT0:220': 'export', 'AUSLAND0:221': 'abroad', 'AUSGENOMMEN:230': 'exempt' };
  const known = seeded[`${taxCode}:${String(r.formLine)}`];
  const own = ownWords === null ? null : paperTextOf(ctx, taxCode, ownWords);
  if (known !== undefined) return { kind: known, rateBp: 0, reason: own };
  const { label } = (ctx.store.db.prepare('SELECT label FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, taxCode) as { label: string | null } | undefined) ?? { label: null };
  if (label !== null && label.trim() !== '') return { kind: 'zero', rateBp: 0, reason: own ?? label.trim() };
  // A code nobody named: its form line still says a supply abroad (221) or an exempt one (230), nothing else does.
  return { kind: r.formLine === '221' ? 'abroad' : r.formLine === '230' ? 'exempt' : 'zero', rateBp: 0, reason: own };
}

const LOCALE_OF = { de: 'de-CH', fr: 'fr-CH', it: 'it-CH', en: 'en' } as const satisfies Record<(typeof PAPER_TEXT_LANGUAGES)[number], SheetLocale>;

/** The tax codes with TILL's own words for a code without tax, per language: what the paper says while no own sentence stands. */
export function listTaxCodesWithWords(ctx: WorkspaceContext, filter: { includeArchived?: boolean }): Result {
  const answer = listTaxCodes(ctx, filter);
  if (!answer.ok) return answer;
  const codes = (answer as unknown as { taxCodes: { code: string; kind: string }[] }).taxCodes;
  return {
    ...answer,
    taxCodes: codes.map((c) => {
      if (!PAPER_TEXT_KINDS.has(c.kind)) return c;
      const said = vatStatementOf(ctx, c.code, null);
      const words = (l: (typeof PAPER_TEXT_LANGUAGES)[number]): string => (said.kind === 'output' ? '' : (said.reason ?? sheetWords(LOCALE_OF[l])[said.kind]));
      return { ...c, paperWords: Object.fromEntries(PAPER_TEXT_LANGUAGES.map((l) => [l, words(l)])) };
    }),
  };
}

/**
 * The traces as rows, the highest rate first. A leg without a trace carries no VAT statement: `netMinor` less every traced
 * base stands as «without VAT». A row whose base and tax are both nothing is none.
 */
export function vatRowsOf(ctx: WorkspaceContext, traces: readonly VatTraceRow[], netMinor: number, ownWords: string | null = null): VatRow[] {
  const rows = new Map<string, VatRow>();
  const add = (s: { kind: VatKind; rateBp: number; reason: string | null }, base: number, tax: number): void => {
    const key = `${s.kind}:${s.rateBp}:${s.reason ?? ''}`;
    const row = rows.get(key) ?? { ...s, netMinor: 0, taxMinor: 0 };
    row.netMinor += base;
    row.taxMinor += tax;
    rows.set(key, row);
  };
  let traced = 0;
  for (const t of traces) {
    if (t.taxCode === null) continue;
    traced += t.baseMinor;
    add(vatStatementOf(ctx, t.taxCode, t.supplyDate, ownWords), t.baseMinor, t.taxMinor);
  }
  const untraced = traces.some((t) => t.taxCode === null) || netMinor !== traced;
  if (untraced) add({ kind: 'none', rateBp: 0, reason: null }, netMinor - traced, 0);
  const all = [...rows.values()];
  return all
    .filter((r) => r.netMinor !== 0 || r.taxMinor !== 0 || all.length === 1)
    .sort((a, b) => b.rateBp - a.rateBp || a.kind.localeCompare(b.kind) || (a.reason ?? '').localeCompare(b.reason ?? ''));
}

/** What a posted entry stamped, `sign` -1 for a Gutschrift: its figures are positive on paper and negative in the books. */
export function postedVatTraces(ctx: WorkspaceContext, entryId: string, sign: 1 | -1): VatTraceRow[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.tax_code, COALESCE(l.supply_date, e.date) AS supply_date, COALESCE(l.tax_base_minor, 0) AS base, COALESCE(l.tax_amount_minor, 0) AS tax
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
        WHERE l.entry_id = ? AND l.tax_code IS NOT NULL ORDER BY l.rowid`,
    )
    .all(ctx.workspaceId, entryId) as { tax_code: string; supply_date: string; base: number; tax: number }[];
  return rows.map((r) => ({ taxCode: r.tax_code, supplyDate: r.supply_date, baseMinor: sign * r.base || 0, taxMinor: sign * r.tax || 0 }));
}
