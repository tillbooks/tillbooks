/**
 * WHERE AN ENTGELTSMINDERUNG STANDS ON THE RETURN: inside Ziffer 200 (default) or on its own line, Ziffer 235
 * (`vat.reductions_line`, A07 §15). The ESTV allows both: "Wurden die Rabatte, Skonti und Verluste bereits in der
 * Ziffer 200 in Abzug gebracht, erübrigt sich eine Deklaration unter dieser Ziffer." (MWST-Info 15 Ziff. 1.3,
 * MWST-Info 12 Ziff. 18.1.3). Ziffer 299, every line below it and the amount due are the same either way.
 *
 * This file owns three answers, and `computeVatReturn` asks all three:
 *
 *  1. THE SETTING IS READ HERE AND NOWHERE ELSE (`vatReductionsLineOf`).
 *  2. A FILED MONTH KEEPS THE WAY IT WAS FILED (`reductionsLineByMonth`). `vat_mark_filed` stores the value on the
 *     filing's own rows (`period_lock.vat_reductions_line`): the way the caller states, else the way the last recorded
 *     export and the setting agree on (`reductionsChoice` in `abrechnung.ts`; where they differ the filing is refused); a
 *     filing from before the column holds NULL and reads `in_200`. It is asked per MONTH, so a year's return is the sum of its periods' returns even where they were
 *     filed differently.
 *  3. WHAT A REDUCTION IS (`reductionLineIds`), read from what the book stores, never from a sign, an account or a
 *     text:
 *       - every line of the entry an issued credit note posted (`document.type = 'credit_note'`,
 *         `document.posted_entry_id`). Cancelling an invoice posts no credit note: it reverses the invoice's own
 *         entry, which is no reduction and stays in 200;
 *       - the Skonto line of a payment whose allocation on a customer document records one
 *         (`payment_allocation.skonto_minor`);
 *       - the line of each write-off piece (`payment_vat_piece.kind = 'write_off'`, `journal_line_id`), and of the
 *         recovery of a piece whose VAT was corrected: it takes that loss back. The recovery of a write-off that
 *         corrected no VAT took nothing off the turnover, so its line is turnover (200);
 *       - the mirror of any of these lines in a reversal of that entry, found through `reverses_entry_id`.
 *     Everything else stays in 200: an Anzahlung and its clearing, a refund in a settlement file or at the till, a
 *     manual booking, the reversal of a sale.
 *
 * Only lines of a TAXABLE supply (`output`) move, which `computeVatReturn` decides per line: Ziffer 235 is for
 * reductions "aus steuerbaren Leistungen" (same sources). The reduction of an exempt or zero-rated supply stays in
 * 200 AND in its own Ziffer (220, 221, 230), both net: on 235 as well it would be deducted twice.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { countedIn } from './dutyWindow.js';

export const VAT_REDUCTIONS_LINES = ['in_200', 'own_line'] as const;
export type VatReductionsLine = (typeof VAT_REDUCTIONS_LINES)[number];
export const VAT_REDUCTIONS_LINE_DEFAULT: VatReductionsLine = 'in_200';
export const VAT_REDUCTIONS_LINE_SETTING = 'vat.reductions_line';

export function isVatReductionsLine(value: unknown): value is VatReductionsLine {
  return (VAT_REDUCTIONS_LINES as readonly unknown[]).includes(value);
}

function known(value: unknown): VatReductionsLine {
  return isVatReductionsLine(value) ? value : VAT_REDUCTIONS_LINE_DEFAULT;
}

/** The way a filed month keeps, from its stored value: a filing from before the column (NULL) kept `in_200`. */
export const keptReductionsLine = known;

/** The workspace's choice for a period that is not filed; an unknown stored value reads as the default. */
export function vatReductionsLineOf(ctx: WorkspaceContext): VatReductionsLine {
  return known(getSetting<string>(ctx, VAT_REDUCTIONS_LINE_SETTING));
}

/** The way that governs a day: the filing's own when its month is filed, else the setting. */
export function reductionsLineByMonth(ctx: WorkspaceContext): (day: string) => VatReductionsLine {
  const open = vatReductionsLineOf(ctx);
  const filed = new Map(
    (
      ctx.store.db
        .prepare("SELECT period, vat_reductions_line AS line FROM period_lock WHERE workspace_id = ? AND kind = 'hard' AND reason = 'vat_filed'")
        .all(ctx.workspaceId) as { period: string; line: string | null }[]
    ).map((r) => [r.period, known(r.line)] as const),
  );
  return (day) => filed.get(day.slice(0, 7)) ?? open;
}

/** The ids of the journal lines the range counts (`countedIn`) that book an Entgeltsminderung or take one back (see above, 3). */
export function reductionLineIds(ctx: WorkspaceContext, periodStart: string, periodEnd: string): Set<string> {
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const out = new Set<string>();

  // Each entry of the range with the entry it finally mirrors: itself, or for a reversal (or the reversal of a
  // reversal) the booking at the end of the chain. §H-TENANT: every hop stays inside the workspace.
  const counted = countedIn(ctx, 'journal_entry', periodStart, periodEnd);
  const entries = db
    .prepare(
      `WITH RECURSIVE up(entry_id, at_id) AS (
         SELECT id, id FROM journal_entry WHERE workspace_id = ? AND status = 'posted' AND ${counted.sql}
         UNION
         SELECT u.entry_id, e.reverses_entry_id
           FROM up u JOIN journal_entry e ON e.id = u.at_id AND e.workspace_id = ?
          WHERE e.reverses_entry_id IS NOT NULL
       )
       SELECT u.entry_id AS entryId, u.at_id AS rootId
         FROM up u JOIN journal_entry r ON r.id = u.at_id AND r.workspace_id = ?
        WHERE r.reverses_entry_id IS NULL`,
    )
    .all(ws, ...counted.params, ws, ws) as { entryId: string; rootId: string }[];

  const lineIds = db.prepare('SELECT id FROM journal_line WHERE entry_id = ? ORDER BY rowid');
  const linesOf = (entryId: string): string[] => (lineIds.all(entryId) as { id: string }[]).map((r) => r.id);

  const creditNotes = new Set(
    (
      db
        .prepare("SELECT posted_entry_id AS id FROM document WHERE workspace_id = ? AND type = 'credit_note' AND posted_entry_id IS NOT NULL")
        .all(ws) as { id: string }[]
    ).map((r) => r.id),
  );
  // Payments with a Skonto on a customer document, or a write-off or recovery piece.
  const skonto = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT p.journal_entry_id AS id
             FROM payment p JOIN payment_allocation a ON a.payment_id = p.id AND a.workspace_id = p.workspace_id
            WHERE p.workspace_id = ? AND a.target_kind = 'document' AND a.skonto_minor > 0 AND p.journal_entry_id IS NOT NULL`,
        )
        .all(ws) as { id: string }[]
    ).map((r) => r.id),
  );
  /** Per booked piece line: does it stand for a reduction (a loss, or the return of a loss that corrected VAT)? */
  const pieces = new Map<string, boolean>();
  const pieceEntries = new Set<string>();
  for (const r of db
    .prepare(
      `SELECT v.journal_line_id AS lineId, p.journal_entry_id AS entryId, v.kind AS kind, w.vat_booked AS recoveredBooked
         FROM payment_vat_piece v
         JOIN payment p ON p.id = v.payment_id AND p.workspace_id = v.workspace_id
         LEFT JOIN payment_vat_piece w ON w.id = v.recovers_piece_id AND w.workspace_id = v.workspace_id
        WHERE v.workspace_id = ? AND v.journal_line_id IS NOT NULL AND p.journal_entry_id IS NOT NULL`,
    )
    .all(ws) as { lineId: string; entryId: string; kind: string; recoveredBooked: number | null }[]) {
    pieces.set(r.lineId, r.kind === 'write_off' || r.recoveredBooked === 1);
    pieceEntries.add(r.entryId);
  }

  for (const { entryId, rootId } of entries) {
    if (creditNotes.has(rootId)) {
      for (const id of linesOf(entryId)) out.add(id);
      continue;
    }
    if (!skonto.has(rootId) && !pieceEntries.has(rootId)) continue;
    // A payment. Its only tax-coded lines are the Skonto's and the pieces' (an Anzahlung with VAT is refused beside
    // an allocation, `anzahlung_with_allocations`; cash, fee and currency legs carry no code), and only tax-coded
    // lines are asked about, so in an entry with a Skonto every line that is no piece answers as the Skonto's.
    // A reversal writes its mirror line by line in the order of the entry it mirrors, so the place finds the line.
    const own = entryId === rootId ? null : linesOf(entryId);
    linesOf(rootId).forEach((rootLine, i) => {
      const reduces = pieces.get(rootLine) ?? skonto.has(rootId);
      const id = own === null ? rootLine : own[i];
      if (reduces && id !== undefined) out.add(id);
    });
  }
  return out;
}
