/**
 * Whose word a price on a purchase order is (`po_price_statement`, D02 section 7e,
 * `docs/planning/design/stated-price-paper.md`). THE one reader and writer of that table.
 *
 * THE RULE: a price without a mark was stated by nobody. Only a call that says «this is his price, and this is whose word
 * it is» (`priceStatement` on a line of `po_upsert`) states one, and nothing is worked out from the situation. TILL signs
 * the numbers it made itself (`till`), and no word is ever taken for one of those.
 *
 * A word hangs on the PRICE, not on a line: the item, the currency and the exact price per main unit (`samePrice`), so it is
 * true on every line of the order that says exactly that, and on none that says anything else. The last row on a price
 * counts. The table is append-only; only `po_delete` removes the rows of the draft it deletes.
 *
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { isGovernedSeat } from '../access/capability.js';
import { parseOriginRecord } from '../origin.js';
import { isCalendarDate } from '../instance/dates.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { bookToday } from '../time/day.js';
import { factorOf, samePrice } from './orderUnit.js';
import type { MainUnitPrice } from './orderUnit.js';
import { MILLI } from './poLineMath.js';

export type SaidBy = 'person' | 'paper' | 'nobody' | 'till';
const CLAIMS: readonly SaidBy[] = ['person', 'paper', 'nobody'];
const WHO_MIN = 2;
const WHO_MAX = 200;
const REF_MAX = 100;

/** The mark as a caller sends it. */
export interface PriceStatementInput {
  by?: unknown;
  who?: unknown;
  ref?: unknown;
  on?: unknown;
}

/** A mark that was checked. */
export interface PriceClaim {
  by: 'person' | 'paper' | 'nobody';
  who: string | null;
  ref: string | null;
  on: string | null;
}

/** A price in the words an order line says it in. */
export interface PriceOnOrder {
  itemId: string;
  currency: string;
  unitPriceMicro: number;
  priceUnit: number;
  purchaseUnit: string | null;
  purchaseFactor: number | null;
}

export interface PriceStatementRow {
  id: string;
  workspace_id: string;
  po_id: string;
  item_id: string;
  seq: number;
  currency: string;
  unit_price_micro: number;
  price_unit: number;
  purchase_unit: string | null;
  purchase_factor: number | null;
  said_by: SaidBy;
  who: string | null;
  ref: string | null;
  said_on: string | null;
  seat: string;
  own_seat: number;
  released_by: string | null;
  created_at: string;
}

/** Whose seat a call speaks from. `governed`: an agent, a token or a plugin, which names its source. */
export interface StatingSeat {
  seat: string;
  governed: boolean;
  releasedBy: string | null;
}

/**
 * The seat a word is judged and kept as. A released Vorschlag speaks as the seat that FILED it, never as the person who
 * approved it. A rule and a scheduler step, and a Vorschlag one of them filed, have nobody who heard anything: null.
 */
export function statingSeat(ctx: WorkspaceContext): StatingSeat | null {
  const { origin } = ctx;
  if (origin.kind === 'rule' || origin.kind === 'scheduled') return null;
  if (origin.kind !== 'release') return { seat: ctx.actor, governed: origin.kind === 'plugin' || isGovernedSeat(ctx.store, ctx.actor), releasedBy: null };
  const row = ctx.store.db.prepare('SELECT actor, filing_origin_json FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, origin.actionId) as
    | { actor: string; filing_origin_json: string | null }
    | undefined;
  if (row === undefined) return null;
  const filed = filingKind(row.filing_origin_json);
  if (filed === 'rule' || filed === 'scheduled') return null;
  return { seat: row.actor, governed: filed === 'plugin' || isGovernedSeat(ctx.store, row.actor), releasedBy: ctx.actor };
}

function filingKind(json: string | null): string | null {
  try {
    return json === null ? null : (parseOriginRecord(JSON.parse(json))?.kind ?? null);
  } catch {
    return null;
  }
}

function dayOf(v: unknown): string | null {
  return isCalendarDate(v) ? v : null;
}

/**
 * The mark of one line, checked: a claim, null when the line has none, or the refusal. `said.price`: the line states a number
 * of its own in the same call; a word on a price nobody wrote down is a word on whatever TILL fills in. `said.currency`: the
 * call names the currency of the order. Who only passes a word on has to: the draft, the supplier's usual currency and the
 * setting can all change before somebody approves it, and then the offer in euro would be kept as francs.
 */
export function readPriceStatement(ctx: WorkspaceContext, raw: unknown, position: number, said: { price: boolean; currency: boolean }): PriceClaim | null | Result {
  if (raw === undefined || raw === null) return null;
  const bad = (reason: string, more: Record<string, unknown> = {}) => err('invalid_input', { field: 'priceStatement', position, reason, ...more });
  if (typeof raw !== 'object' || Array.isArray(raw)) return bad('not_an_object');
  const m = raw as PriceStatementInput;
  if (typeof m.by !== 'string' || !CLAIMS.includes(m.by as SaidBy)) return bad('by', { allowed: CLAIMS });
  const by = m.by as PriceClaim['by'];
  const seat = statingSeat(ctx);
  if (seat === null) return bad('nobody_to_name');
  if (!said.price) return bad('price_missing');
  if (by === 'nobody') return { by, who: null, ref: null, on: null };
  if (!said.currency && (seat.governed || seat.releasedBy !== null)) return bad('currency_missing', { needs: ['currency'] });

  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
  const given = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
  const who = text(m.who);
  if (given(m.who) && (who === null || who.length < WHO_MIN || who.length > WHO_MAX)) return bad('who', { min: WHO_MIN, max: WHO_MAX });
  const ref = text(m.ref);
  if (given(m.ref) && (ref === null || ref.length > REF_MAX)) return bad('ref', { max: REF_MAX });
  const today = bookToday(ctx);
  const on = given(m.on) ? dayOf(m.on) : null;
  if (given(m.on) && (on === null || on > today)) return bad('on', { expected: 'YYYY-MM-DD', latest: today });
  if (by === 'paper') return ref === null || on === null ? bad('name_the_source', { needs: ['ref', 'on'] }) : { by, who, ref, on };
  // A person at the page says it themselves, today. Everybody who only passes a word on names whose it is and of which day.
  if (seat.governed && (who === null || on === null)) return bad('name_the_source', { needs: ['who', 'on'] });
  return { by, who, ref, on: on ?? today };
}

export function isClaim(v: PriceClaim | null | Result): v is PriceClaim | null {
  return v === null || (v as { by?: unknown }).by !== undefined;
}

/** Every mark of a call's lines, or the first refusal: what the save checks and what the filing of a Vorschlag checks before it. */
export function readPriceStatements(ctx: WorkspaceContext, input: { lines?: unknown; currency?: unknown }): { claims: (PriceClaim | null)[] } | { refusal: Result } {
  const claims: (PriceClaim | null)[] = [];
  const currency = typeof input.currency === 'string' && input.currency !== '';
  for (const [i, line] of (Array.isArray(input.lines) ? input.lines : []).entries()) {
    const l = (line ?? {}) as { priceStatement?: unknown; unitPriceMicro?: unknown; unitPriceRappen?: unknown; unitPriceMinor?: unknown };
    // `unitPriceMinor` is the boundary's name for the Rappen price: the filing of a Vorschlag may still read it.
    const price = [l.unitPriceMicro, l.unitPriceRappen, l.unitPriceMinor].some((v) => typeof v === 'number');
    const claim = readPriceStatement(ctx, l.priceStatement, i + 1, { price, currency });
    if (!isClaim(claim)) return { refusal: claim };
    claims.push(claim);
  }
  return { claims };
}

// --- The rows ------------------------------------------------------------------------------------

const mainUnitPrice = (p: { unitPriceMicro: number; priceUnit: number; purchaseFactor: number | null }): MainUnitPrice => ({
  micro: p.unitPriceMicro,
  mainMilli: p.priceUnit * factorOf(p.purchaseFactor) * MILLI,
});

/** The same price of the same item: 0.50 a piece is 5.00 per 10, and 45.00 a piece is not 45.00 per Karton. */
export function samePriceOnOrder(a: PriceOnOrder, b: PriceOnOrder): boolean {
  return a.itemId === b.itemId && a.currency === b.currency && samePrice(mainUnitPrice(a), mainUnitPrice(b));
}

export function priceOfStatement(r: PriceStatementRow): PriceOnOrder {
  return { itemId: r.item_id, currency: r.currency, unitPriceMicro: r.unit_price_micro, priceUnit: r.price_unit, purchaseUnit: r.purchase_unit, purchaseFactor: r.purchase_factor };
}

/** Every word and signature of an order, oldest first. */
export function priceStatementsOf(ctx: WorkspaceContext, poId: string): PriceStatementRow[] {
  return ctx.store.db.prepare('SELECT * FROM po_price_statement WHERE workspace_id = ? AND po_id = ? ORDER BY seq').all(ctx.workspaceId, poId) as PriceStatementRow[];
}

const states = (r: PriceStatementRow | undefined): r is PriceStatementRow => r !== undefined && (r.said_by === 'person' || r.said_by === 'paper');

/** The word that stands on exactly this price: the last row on it, when a person or a paper said it. */
export function standingWord(rows: readonly PriceStatementRow[], price: PriceOnOrder): PriceStatementRow | null {
  const last = rows.filter((r) => samePriceOnOrder(priceOfStatement(r), price)).at(-1);
  return states(last) ? last : null;
}

/** Every word that stands on a price of the item, whatever the lines say by now. */
export function standingWordsOfItem(rows: readonly PriceStatementRow[], itemId: string): PriceStatementRow[] {
  const own = rows.filter((r) => r.item_id === itemId);
  return own.filter((r) => states(r) && standingWord(own, priceOfStatement(r))?.id === r.id);
}

/** Did TILL ever write this price on this order? A word taken back in between washes nothing clean. */
export function signedByTill(rows: readonly PriceStatementRow[], price: PriceOnOrder): boolean {
  return rows.some((r) => r.said_by === 'till' && samePriceOnOrder(priceOfStatement(r), price));
}

/** The word on a line as `po_get` answers it. */
export function statementView(r: PriceStatementRow | null): Record<string, unknown> | null {
  return r === null ? null : { by: r.said_by, who: r.who, ref: r.ref, on: r.said_on, seat: r.seat, at: r.created_at, releasedBy: r.released_by };
}

/** One line of a save, as far as whose word its price is matters. */
export interface StatedLine {
  /** Null: a line without an item, whose price teaches nothing. */
  price: PriceOnOrder | null;
  claim: PriceClaim | null;
  /** TILL converted this price or took the item's own cost. */
  tillsOwn: boolean;
  /** The line belongs to an agreement or draws on one. */
  agreed: boolean;
}

export type StatementWarning = { code: 'price_is_tills_own' | 'price_is_agreed' | 'price_without_item'; position: number; itemId: string | null; enterWith?: string };

/**
 * Keep the words of a save and sign TILL's own numbers, inside the caller's transaction. The signatures come first, so a mark
 * on a number TILL made in the same save is seen. A word that cannot stand is not stored and answered as a warning: it never
 * stops an order. `looksLikeTills` asks the fill again for a price that was only ever proposed.
 */
export function keepPriceStatements(ctx: WorkspaceContext, poId: string, lines: readonly StatedLine[], looksLikeTills: (position: number) => boolean): StatementWarning[] {
  const rows = priceStatementsOf(ctx, poId);
  const write = (price: PriceOnOrder, by: SaidBy, claim: PriceClaim | null, seat: StatingSeat): void => {
    const row: PriceStatementRow = {
      id: ctx.ids.next('postmt'), workspace_id: ctx.workspaceId, po_id: poId, item_id: price.itemId, seq: (rows.at(-1)?.seq ?? 0) + 1,
      currency: price.currency, unit_price_micro: price.unitPriceMicro, price_unit: price.priceUnit,
      purchase_unit: factorOf(price.purchaseFactor) > 1 ? price.purchaseUnit : null, purchase_factor: factorOf(price.purchaseFactor) > 1 ? price.purchaseFactor : null,
      said_by: by, who: claim?.who ?? null, ref: claim?.ref ?? null, said_on: claim?.on ?? null,
      seat: seat.seat, own_seat: by !== 'till' && !seat.governed ? 1 : 0, released_by: seat.releasedBy, created_at: ctx.clock.now(),
    };
    const cols = Object.keys(row);
    ctx.store.db.prepare(`INSERT INTO po_price_statement (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row));
    rows.push(row);
  };
  for (const l of lines) {
    if (l.price === null || !l.tillsOwn || standingWord(rows, l.price) !== null || signedByTill(rows, l.price)) continue;
    write(l.price, 'till', null, { seat: ctx.actor, governed: true, releasedBy: null });
  }
  const warnings: StatementWarning[] = [];
  const seat = statingSeat(ctx);
  if (seat === null) return warnings;
  const kept: { price: PriceOnOrder; claim: PriceClaim }[] = [];
  lines.forEach((l, i) => {
    if (l.claim === null) return;
    const why = l.price === null ? 'price_without_item' : wordCannotStand(rows, { price: l.price, agreed: l.agreed }, () => looksLikeTills(i));
    if (l.claim.by === 'nobody' ? l.price === null : why !== null) {
      if (l.claim.by !== 'nobody') warnings.push({ code: why!, position: i + 1, itemId: l.price?.itemId ?? null, ...(why === 'price_is_tills_own' ? { enterWith: 'supplier_price_upsert' } : {}) });
      return;
    }
    kept.push({ price: l.price as PriceOnOrder, claim: l.claim });
  });

  // What this save says on each price, in the order of its lines: a claim said twice counts once, at the last line that says it,
  // and what stands before a «nobody» is taken back by it.
  const before = [...rows];
  const on = (list: readonly PriceStatementRow[], price: PriceOnOrder): PriceStatementRow[] => list.filter((r) => samePriceOnOrder(priceOfStatement(r), price));
  kept.forEach(({ price, claim }, n) => {
    const same = kept.map((k, at) => ({ ...k, at })).filter((k) => samePriceOnOrder(k.price, price));
    if (same.some((k) => k.at > n && (k.claim.by === 'nobody' || sameClaim(k.claim, claim)))) return;
    if (claim.by === 'nobody') {
      // A person takes back their own word too when an agent's «nobody» already stands on it: where only a person's word counts
      // (`learn_price_word` = `own`), the agent's took nothing back.
      const words = on(rows, price);
      const open = states(words.at(-1)) || (!seat.governed && states(wordsOfPersons(words).at(-1)));
      if (same.at(-1)?.at === n && open) write(price, 'nobody', null, seat);
      return;
    }
    const words = same.filter((k) => k.claim.by !== 'nobody' && !same.some((o) => o.at > k.at && (o.claim.by === 'nobody' || sameClaim(o.claim, k.claim))));
    // The same words again write no row. A person who confirms with their own seat what an agent passed on says something new.
    // A word written again only because another price stood in between is one word.
    const stood = on(before, price).filter((r, i, all) => all[i + 1] === undefined || !states(r) || !sameClaim(claimOf(r), claimOf(all[i + 1]!)));
    const said = (k: number): boolean =>
      stood.length >= k && stood.slice(-k).every((r, j) => states(r) && sameClaim(claimOf(r), words[j]!.claim) && r.own_seat >= (seat.governed ? 0 : 1));
    let known = words.length;
    while (known > 0 && !said(known)) known -= 1;
    const at = words.findIndex((k) => k.at === n);
    if (at < known) {
      // Unless the order said another price in between that no line holds any more: then the last one is the younger word again.
      const last = stood.at(-1)!;
      const between = (w: PriceStatementRow): boolean => w.seq > last.seq && !lines.some((o) => o.price !== null && samePriceOnOrder(o.price, priceOfStatement(w)));
      if (at !== words.length - 1 || !standingWordsOfItem(rows, price.itemId).some(between)) return;
    }
    write(price, claim.by, claim, seat);
  });
  return warnings;
}

/** The rows that count where only a person's own word does (`learn_price_word` = `own`): theirs, and what TILL signed. */
export const wordsOfPersons = (rows: readonly PriceStatementRow[]): PriceStatementRow[] => rows.filter((r) => r.own_seat === 1 || r.said_by === 'till');

const claimOf = (r: PriceStatementRow): PriceClaim => ({ by: r.said_by as PriceClaim['by'], who: r.who, ref: r.ref, on: r.said_on });
const sameClaim = (a: PriceClaim, b: PriceClaim): boolean => a.by === b.by && a.who === b.who && a.ref === b.ref && a.on === b.on;

/** Why no word is kept on this price, for the save and for the card of a waiting one: it is agreed, or TILL made it. Null: it is kept. */
export function wordCannotStand(rows: readonly PriceStatementRow[], line: { price: PriceOnOrder; agreed: boolean }, looksLikeTills: () => boolean): 'price_is_agreed' | 'price_is_tills_own' | null {
  if (line.agreed) return 'price_is_agreed';
  return signedByTill(rows, line.price) || looksLikeTills() ? 'price_is_tills_own' : null;
}

/** `delete_item` only: TILL's signature under a number of its own says nothing once no order holds the item. A word is never deleted. */
export function deleteSignaturesOfItem(ctx: WorkspaceContext, itemId: string): void {
  ctx.store.db.prepare("DELETE FROM po_price_statement WHERE workspace_id = ? AND item_id = ? AND said_by = 'till'").run(ctx.workspaceId, itemId);
}

/** `po_delete` only: a draft that is deleted takes its words with it. */
export function deletePriceStatements(ctx: WorkspaceContext, poId: string): void {
  ctx.store.db.prepare('DELETE FROM po_price_statement WHERE workspace_id = ? AND po_id = ?').run(ctx.workspaceId, poId);
}
