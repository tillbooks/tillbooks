/**
 * A10 US-A10.28 (D315): A LINE WITHOUT A PRICE. Everything a person types is stored at once, so a line exists before
 * its price does. Such a line is stored with price 0 and `document_line.price_open = 1`; a price typed as 0 is a price.
 * Issuing refuses `line_without_price` for every document type, so an open price never reaches a customer or the books.
 *
 * The flag is the caller's word for one line (`priceOpen: true`). A caller who rewrites the lines and does not know
 * the flag (an older client that sends price 0 back) leaves it standing: nobody stated a price. That holds for the line,
 * however it was recognised: by the id it sends (`settleOpenPrices`), or by its content (`keepOpenPrices`, once the
 * rewrite knows which stored line each sent one is). `priceOpen: false` beside a 0 states it.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { PRICE_ACT } from './linePrice.js';

type AnyLine = Record<PropertyKey, unknown>;

/** The ids of a document's lines whose price is open. */
export function openLineIds(ctx: WorkspaceContext, documentId: string): Set<string> {
  const rows = ctx.store.db
    .prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ? AND price_open = 1')
    .all(ctx.workspaceId, documentId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/** The lines of one call with `priceOpen` settled: an open line carries price 0 and the flag, every other none. */
export function settleOpenPrices<L>(lines: readonly L[] | undefined, open: ReadonlySet<string> = new Set()): { ok: true; lines: L[] | undefined } | { ok: false; result: Result } {
  if (!Array.isArray(lines)) return { ok: true, lines: lines as undefined };
  const out: L[] = [];
  for (const [index, given] of (lines as readonly L[]).entries()) {
    const line = given as AnyLine | null;
    if (line === null || typeof line !== 'object') {
      out.push(given);
      continue;
    }
    const position = index + 1;
    const flag = line.priceOpen;
    if (flag !== undefined && flag !== null && typeof flag !== 'boolean') return { ok: false, result: err('invalid_input', { field: 'priceOpen', position }) };
    const price = line.unitPriceMinor;
    const none = price === undefined || price === null || price === 0;
    if (flag === true && !none) {
      return { ok: false, result: err('invalid_input', { field: 'priceOpen', position, unitPriceMinor: price, reason: 'a line with a price has no open price: leave priceOpen out' }) };
    }
    // A stated 0 is a price (`document_edit` says so); a rewrite that merely sends 0 back is not.
    const stays = line[PRICE_ACT] !== 'typed' && flag !== true && flag !== false && line.fillFromItem !== true && none && typeof line.id === 'string' && open.has(line.id);
    if (flag === true || stays) out.push({ ...line, unitPriceMinor: 0, priceOpen: true } as L);
    else if (flag !== undefined) {
      const { priceOpen: _p, ...rest } = line;
      void _p;
      // «not open» beside a 0, on a line that is open or cannot say which one it is: the 0 is stated.
      const stated = flag === false && price === 0 && (typeof line.id !== 'string' || open.has(line.id));
      out.push((stated ? { ...rest, [PRICE_ACT]: 'typed' } : rest) as L);
    } else out.push(given);
  }
  return { ok: true, lines: out };
}

/**
 * The lines about to be written, with the price still open on every line that stays an open stored line (`ids`, by index)
 * and says 0 without stating it. `sent` is what the call handed over, by index.
 */
export function keepOpenPrices<L extends object>(lines: readonly L[], sent: readonly unknown[] | undefined, ids: readonly (string | undefined)[], open: ReadonlySet<string>): L[] {
  if (open.size === 0) return [...lines];
  return lines.map((l, index) => {
    const id = ids[index];
    const line = l as AnyLine;
    const given = (sent?.[index] ?? {}) as AnyLine;
    if (id === undefined || !open.has(id) || line.unitPriceMinor !== 0 || line.priceOpen === true) return l;
    if (given[PRICE_ACT] === 'typed' || given.fillFromItem === true) return l;
    return { ...l, priceOpen: true };
  });
}

/** The refusal an issue meets while a line has no price, naming the positions; null when every line has one. */
export function openPriceRefusal(ctx: WorkspaceContext, documentId: string): Result | null {
  const rows = ctx.store.db
    .prepare('SELECT id, position FROM document_line WHERE workspace_id = ? AND document_id = ? AND price_open = 1 ORDER BY position')
    .all(ctx.workspaceId, documentId) as { id: string; position: number }[];
  if (rows.length === 0) return null;
  return err('line_without_price', { documentId, positions: rows.map((r) => r.position), lineIds: rows.map((r) => r.id) });
}
