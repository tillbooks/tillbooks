/**
 * Which invoices a payment is for, and how much: the ticks and the amount of an opened row (`open-items-2`).
 *
 * The two follow each other. A tick makes the amount what the ticked invoices still owe; a typed amount fills from the
 * oldest invoice and ticks what it reaches, and keeps the ticks while it is a part of what is ticked; an amount typed
 * beside one invoice (`split`) is what the person decided, and the amount above is their sum.
 *
 * It decides nothing that is booked: the engine turns ticks and amount into allocations, previews them and refuses what
 * may not be. The sums here are what a person would add up on paper from the figures in front of them.
 */
import { parseAmountToMinor } from '../Payments/amount';
import type { SeenOpen } from '../Payments/intent';
import type { OpenItem } from './model';

/** One invoice money can arrive for. `dueMinor`: what a payment can still settle on it, the engine's own figure. */
export interface Payable {
  id: string;
  currency: string;
  dueMinor: number;
  dueDate: string | null;
  overdue: boolean;
}

export interface PaySelection {
  /** One payment is one currency: ticking an invoice in another one starts again there. */
  currency: string;
  ticked: readonly string[];
  /** As typed. */
  amount: string;
  /** What the person typed per invoice; null while the engine splits, oldest due first. */
  split: Readonly<Record<string, number>> | null;
  /** The amount is the person's own, not the sum of the ticks: new figures leave it as it is. */
  typed?: boolean;
}

/** `19'409.65`: what an amount field is filled with. `parseAmountToMinor` reads it back to the same Rappen. */
export function amountText(minor: number): string {
  const whole = String(Math.floor(minor / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${whole}.${String(minor % 100).padStart(2, '0')}`;
}

/** The invoices still open as of today, oldest due first (none given counts as the latest). */
export function openInvoices(items: readonly OpenItem[]): OpenItem[] {
  return items
    .filter((i) => i.kind === 'document' && i.documentId !== null && i.direction === 'incoming' && i.openMinor - i.creditedOpenMinor > 0)
    .sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
}

/** Those of them that still want money: an invoice paid with a day ahead wants none (the engine counts it already). */
export function payablesOf(items: readonly OpenItem[]): Payable[] {
  return openInvoices(items)
    .map((i) => ({ id: i.documentId as string, currency: i.currency, dueMinor: i.payableMinor ?? i.openMinor - i.creditedOpenMinor - (i.paidAhead?.minor ?? 0), dueDate: i.dueDate, overdue: i.overdue }))
    .filter((p) => p.dueMinor > 0);
}

export interface CreditNote {
  item: OpenItem;
  /** What of it no open invoice uses. */
  minor: number;
}

/** The credit notes that are more than their invoice still needs: what of them waits, to be paid out on the payments page. */
export function freeNotesOf(items: readonly OpenItem[]): CreditNote[] {
  const over = new Map(items.filter((i) => i.kind === 'document' && i.direction === 'incoming' && i.creditedOpenMinor > 0).map((i) => [i.documentId, Math.max(0, i.creditedOpenMinor - i.openMinor)]));
  return items.flatMap((item) => {
    if (item.kind !== 'document' || item.documentId === null || item.openMinor >= 0) return [];
    const left = over.get(item.creditedDocumentId) ?? -item.openMinor;
    const minor = Math.min(item.payableMinor ?? -item.openMinor, -item.openMinor, left);
    if (over.has(item.creditedDocumentId)) over.set(item.creditedDocumentId, left - minor);
    return minor > 0 ? [{ item, minor }] : [];
  });
}

/** What stands on the screen for these, as the engine is told: open on each, and received but not assigned. */
export const seenOf = (all: readonly Payable[], ids: readonly string[], unassignedMinor: number): SeenOpen[] => all.filter((p) => ids.includes(p.id)).map((p) => ({ documentId: p.id, seenOpenMinor: p.dueMinor, seenUnassignedMinor: unassignedMinor }));

const inCurrency = (all: readonly Payable[], currency: string) => all.filter((p) => p.currency === currency);
const sum = (of: readonly Payable[]) => of.reduce((n, p) => n + p.dueMinor, 0);
const tickedOf = (all: readonly Payable[], s: PaySelection) => inCurrency(all, s.currency).filter((p) => s.ticked.includes(p.id));

/** What the ticked invoices still owe. */
export const tickedMinor = (all: readonly Payable[], s: PaySelection): number => sum(tickedOf(all, s));

function ticking(all: readonly Payable[], currency: string, ids: readonly string[]): PaySelection {
  const ticked = inCurrency(all, currency).filter((p) => ids.includes(p.id));
  return { currency, ticked: ticked.map((p) => p.id), amount: ticked.length === 0 ? '' : amountText(sum(ticked)), split: null };
}

/**
 * A single invoice (or the one asked for) stands ticked with its amount; several wait for the person. `empty`: nothing is
 * ticked, also not a single one (the Kundenakte moves from customer to customer by itself).
 */
export function startSelection(all: readonly Payable[], preset: string | null = null, empty = false): PaySelection | null {
  if (all.length === 0) return null;
  const chosen = empty ? undefined : all.length === 1 ? all[0]! : all.find((p) => p.id === preset);
  return ticking(all, (chosen ?? all[0]!).currency, chosen === undefined ? [] : [chosen.id]);
}

export function toggle(all: readonly Payable[], s: PaySelection, id: string): PaySelection {
  const row = all.find((p) => p.id === id);
  if (row === undefined) return s;
  if (row.currency !== s.currency) return ticking(all, row.currency, [id]);
  return ticking(all, s.currency, s.ticked.includes(id) ? s.ticked.filter((x) => x !== id) : [...s.ticked, id]);
}

/**
 * The same choice over figures read again: what is still open keeps its tick and what was typed stays as typed. An amount
 * that was only the sum of the ticks is the new sum, except after a refused press (`refused`): then it stays too, and only
 * the person changes it. Null when nothing is left to choose from.
 */
export function carriedOver(all: readonly Payable[], s: PaySelection, refused = false): PaySelection | null {
  if (all.length === 0) return null;
  const pool = inCurrency(all, s.currency);
  if (pool.length === 0) return ticking(all, all[0]!.currency, []);
  if (s.split !== null) {
    const split = Object.fromEntries(pool.flatMap((p) => ((s.split![p.id] ?? 0) > 0 ? [[p.id, s.split![p.id]!]] : [])));
    const total = Object.values(split).reduce((n, x) => n + x, 0);
    return { currency: s.currency, ticked: Object.keys(split), amount: total === 0 ? '' : amountText(total), split };
  }
  if (s.typed !== true && !refused) return ticking(all, s.currency, s.ticked);
  return { ...s, typed: true, ticked: pool.filter((p) => s.ticked.includes(p.id)).map((p) => p.id) };
}

/** Without these: they take no money any more. */
export const without = (all: readonly Payable[], s: PaySelection, gone: readonly string[], refused: boolean): PaySelection | null => carriedOver(all.filter((p) => !gone.includes(p.id)), s, refused);

export function typeAmount(all: readonly Payable[], s: PaySelection, amount: string): PaySelection {
  const next: PaySelection = { ...s, amount, split: null, typed: amount.trim() !== '' };
  const pool = inCurrency(all, s.currency);
  if (pool.length < 2 && s.ticked.length > 0) return next;
  const typed = parseAmountToMinor(amount) ?? 0;
  if (typed === 0) return { ...next, ticked: [] };
  if (s.ticked.length > 0 && typed <= tickedMinor(all, s)) return next;
  let left = typed;
  const ticked: string[] = [];
  for (const p of pool) {
    if (left <= 0) break;
    ticked.push(p.id);
    left -= Math.min(left, p.dueMinor);
  }
  return { ...next, ticked };
}

/** What each ticked invoice gets: as typed beside it, else oldest due first. */
export function partsOf(all: readonly Payable[], s: PaySelection): Record<string, number> {
  if (s.split !== null) return { ...s.split };
  let left = parseAmountToMinor(s.amount) ?? 0;
  const out: Record<string, number> = {};
  for (const p of tickedOf(all, s)) {
    out[p.id] = Math.min(left, p.dueMinor);
    left -= out[p.id]!;
  }
  return out;
}

/** An amount typed beside one invoice: never more than it owes, and nothing takes its tick away. */
export function typePart(all: readonly Payable[], s: PaySelection, id: string, text: string): PaySelection {
  const parts = partsOf(all, s);
  const split: Record<string, number> = {};
  let total = 0;
  for (const p of inCurrency(all, s.currency)) {
    const part = p.id === id ? Math.min(parseAmountToMinor(text) ?? 0, p.dueMinor) : (parts[p.id] ?? 0);
    if (part <= 0) continue;
    split[p.id] = part;
    total += part;
  }
  return { currency: s.currency, ticked: Object.keys(split), amount: total === 0 ? '' : amountText(total), split };
}

export interface Suggestion {
  count: number;
  /** The late ones; without a late one, all of them. */
  overdue: boolean;
  amountMinor: number;
  selection: PaySelection;
}

/** Offered while nothing is ticked and there is something to choose from (`from`: that many at least). */
export function suggestion(all: readonly Payable[], s: PaySelection, from = 2): Suggestion | null {
  const pool = inCurrency(all, s.currency);
  if (s.ticked.length > 0 || pool.length < from) return null;
  const late = pool.filter((p) => p.overdue);
  const chosen = late.length > 0 ? late : pool;
  return { count: chosen.length, overdue: late.length > 0, amountMinor: sum(chosen), selection: ticking(all, s.currency, chosen.map((p) => p.id)) };
}
