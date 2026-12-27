/**
 * What the engine answers about containers with a deposit, read into the page's own shapes, and the words that count them.
 * No amount is worked out here: every figure of money comes from `container_balance` (its `plan` for a slip).
 */
import { formatMoney } from '../../i18n';
import type { Err } from '../../lib/client';

export type Size = 'phone' | 'mid' | 'wide';
export type SlipForm = 'slip' | 'sum_line' | 'by_invoice';
export type ContainersView = 'by_customer' | 'return' | 'board';

export interface Container {
  itemId: string;
  name: string;
  depositMinor: number;
  currency: string;
  keptTaxCode: string | null;
  holds: { itemId: string; name: string; qty: number }[];
}

/** What one customer has of one container. */
export interface Held {
  itemId: string;
  name: string;
  out: number;
  drafts: number;
  /** What can still be counted: out, less what waits in draft credit notes. */
  free: number;
  depositMinor: number;
  since: string | null;
}

export interface Customer {
  id: string;
  name: string;
  held: Held[];
  depositMinor: number;
  since: string | null;
}

/** A deposit line of an issued invoice. */
export interface OutLine {
  documentId: string;
  number: string;
  day: string;
  position: number;
  itemId: string;
  name: string;
  qty: number;
  unitMinor: number;
  stillOut: number;
  drafts: number;
}

export interface Note {
  id: string;
  number: string | null;
  status: string;
  day: string;
  invoiceId: string;
  amountMinor: number;
  withGoods: boolean;
  lines: { position: number; itemId: string; name: string; qty: number; unitMinor: number }[];
}

export interface Keep {
  id: string;
  day: string;
  amountMinor: number;
  takenBackOn: string | null;
  lines: { itemId: string; name: string; qty: number; unitMinor: number }[];
}

export interface PlanLine {
  itemId: string;
  name: string;
  qty: number;
  unitMinor: number;
  amountMinor: number;
}

/** What a slip would book, as the engine says it. */
export interface Plan {
  back: { notes: { invoiceId: string; number: string; amountMinor: number; lines: PlanLine[] }[]; amountMinor: number; refusal: Err | null };
  kept: { onDay: string; taxed: boolean; taxCodes: (string | null)[]; lines: PlanLine[]; amountMinor: number; taxMinor: number | null; refusal: Err | null };
  takes: { documentId: string; position: number; back: number; kept: number }[];
}

export interface Detail {
  lines: OutLine[];
  notes: Note[];
  keeps: Keep[];
  plan: Plan | null;
}

/** What an agent proposes for a customer, waiting for a person. */
export interface Proposal {
  actionId: string;
  contactId: string;
  act: 'back' | 'lost';
  reason: string | null;
  counts: Record<string, string>;
  /** What the same slip counted as coming back when a loss was proposed: it moves which deposits are kept. */
  beside: Record<string, string>;
  onDay: string | null;
  taxCode: string | null;
}

/** What was typed on the slip of one customer. */
export interface Entry {
  back: Record<string, string>;
  lost: Record<string, string>;
  day: string | null;
  tax: string | null;
}
export const EMPTY_ENTRY: Entry = { back: {}, lost: {}, day: null, tax: null };

type Raw = Record<string, unknown>;
const rows = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter((r): r is Raw => r !== null && typeof r === 'object') : []);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const refusalIn = (v: unknown): Err | null => (v !== null && typeof v === 'object' && typeof (v as Raw).error === 'string' ? (v as Err) : null);

export const parseContainers = (body: unknown): Container[] =>
  rows((body as Raw | null)?.containers).map((c) => ({
    itemId: text(c.itemId),
    name: text(c.itemName),
    depositMinor: num(c.depositMinor),
    currency: text(c.currency),
    keptTaxCode: textOrNull(c.keptTaxCode),
    holds: rows(c.holds).map((h) => ({ itemId: text(h.itemId), name: text(h.itemName), qty: num(h.qty) })),
  }));

/** The customers with something out, the largest deposit first (the engine's order of the rows). */
export function parseCustomers(body: unknown): Customer[] {
  const out = new Map<string, Customer>();
  for (const r of rows((body as Raw | null)?.rows)) {
    if (num(r.stillOut) <= 0) continue;
    const id = text(r.contactId);
    const c = out.get(id) ?? { id, name: text(r.contactName), held: [], depositMinor: 0, since: null };
    const drafts = num(r.inDrafts);
    c.held.push({ itemId: text(r.itemId), name: text(r.itemName), out: num(r.stillOut), drafts, free: num(r.stillOut) - drafts, depositMinor: num(r.depositMinor), since: textOrNull(r.since) });
    c.depositMinor += num(r.depositMinor);
    const since = textOrNull(r.since);
    if (since !== null && (c.since === null || since < c.since)) c.since = since;
    out.set(id, c);
  }
  return [...out.values()]
    .map((c) => ({ ...c, held: c.held.sort((a, b) => b.depositMinor - a.depositMinor || a.name.localeCompare(b.name, 'de-CH')) }))
    .sort((a, b) => b.depositMinor - a.depositMinor || a.name.localeCompare(b.name, 'de-CH'));
}

const planLines = (v: unknown): PlanLine[] => rows(v).map((l) => ({ itemId: text(l.itemId), name: text(l.itemName), qty: num(l.qty), unitMinor: num(l.unitMinor), amountMinor: num(l.amountMinor) }));

function parsePlan(v: unknown): Plan | null {
  if (v === null || typeof v !== 'object') return null;
  const back = ((v as Raw).back ?? {}) as Raw;
  const kept = ((v as Raw).kept ?? {}) as Raw;
  return {
    back: {
      notes: rows(back.creditNotes).map((n) => ({ invoiceId: text(n.invoiceId), number: text(n.invoiceNumber), amountMinor: num(n.amountMinor), lines: planLines(n.lines) })),
      amountMinor: num(back.amountMinor),
      refusal: refusalIn(back.refusal),
    },
    kept: {
      onDay: text(kept.onDay),
      taxed: kept.taxed === true,
      taxCodes: Array.isArray(kept.taxCodes) ? kept.taxCodes.map(textOrNull) : [],
      lines: planLines(kept.lines),
      amountMinor: num(kept.amountMinor),
      taxMinor: typeof kept.taxMinor === 'number' ? kept.taxMinor : null,
      refusal: refusalIn(kept.refusal),
    },
    takes: rows((v as Raw).takes).map((t) => ({ documentId: text(t.documentId), position: num(t.position), back: num(t.back), kept: num(t.kept) })),
  };
}

export function parseDetail(body: unknown): Detail {
  const b = (body ?? {}) as Raw;
  return {
    lines: rows(b.invoices).map((d) => ({
      documentId: text(d.documentId),
      number: text(d.number),
      day: text(d.day),
      position: num(d.position),
      itemId: text(d.itemId),
      name: text(d.itemName),
      qty: num(d.qty),
      unitMinor: num(d.unitMinor),
      stillOut: num(d.stillOut),
      drafts: num(d.inDrafts),
    })),
    notes: rows(b.notes).map((n) => ({
      id: text(n.creditNoteId),
      number: textOrNull(n.number),
      status: text(n.status),
      day: text(n.day),
      invoiceId: text(n.invoiceId),
      amountMinor: num(n.amountMinor),
      withGoods: n.withGoods === true,
      lines: rows(n.lines).map((l) => ({ position: num(l.position), itemId: text(l.itemId), name: text(l.itemName), qty: num(l.qty), unitMinor: num(l.unitMinor) })),
    })),
    keeps: rows(b.keeps).map((k) => ({
      id: text(k.id),
      day: text(k.onDay),
      amountMinor: num(k.amountMinor),
      takenBackOn: textOrNull(k.takenBackOn),
      lines: rows(k.lines).map((l) => ({ itemId: text(l.itemId), name: text(l.itemName), qty: num(l.qty), unitMinor: num(l.unitMinor) })),
    })),
    plan: parsePlan(b.plan),
  };
}

const countsOf = (lines: unknown): Record<string, string> => Object.fromEntries(rows(lines).map((l) => [text(l.itemId), String(num(l.qty))]));

/** The open proposals to pay back or to keep. One whose containers moved since is left to «Pendenzen», which says so. */
export function parseProposals(body: unknown): Proposal[] {
  return rows((body as Raw | null)?.actions).flatMap((a): Proposal[] => {
    const act = a.actionTool === 'container_return' ? 'back' : a.actionTool === 'container_keep' ? 'lost' : null;
    const p = (a.payload ?? null) as Raw | null;
    if (act === null || a.status !== 'pending' || a.changedSinceProposal === true || typeof a.actionId !== 'string') return [];
    if (p === null || typeof p.contactId !== 'string' || p.takeBack === true) return [];
    return [
      {
        actionId: a.actionId,
        contactId: p.contactId,
        act,
        reason: textOrNull(a.agentReason),
        counts: countsOf(p.lines),
        beside: countsOf(p.beside),
        onDay: textOrNull(p.onDay),
        taxCode: textOrNull(p.taxCode),
      },
    ];
  });
}

/** At which prices what is free of a container goes back, the oldest first; nothing while there is one price. */
export function pricesOf(detail: Detail | null, itemId: string): { qty: number; unitMinor: number }[] {
  const out = (detail?.lines ?? []).filter((l) => l.itemId === itemId && l.stillOut > 0);
  if (new Set(out.map((l) => l.unitMinor)).size < 2) return [];
  const runs: { qty: number; unitMinor: number }[] = [];
  for (const l of out) {
    const qty = l.stillOut - l.drafts;
    const last = runs[runs.length - 1];
    if (qty <= 0) continue;
    if (last?.unitMinor === l.unitMinor) last.qty += qty;
    else runs.push({ qty, unitMinor: l.unitMinor });
  }
  return runs;
}

export const countOf = (typed: string | undefined): number => (typed === undefined || typed === '' ? 0 : Number(typed));
/** Only digits are a count; six are more containers than any customer has. */
export const digits = (typed: string): string => typed.replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, 6);

/** The counts of one side of a slip as the engine takes them, nothing for a zero. */
export const linesOf = (counts: Readonly<Record<string, string>>): { itemId: string; qty: number }[] =>
  Object.entries(counts).flatMap(([itemId, v]) => (countOf(v) > 0 ? [{ itemId, qty: countOf(v) }] : []));

export const sameCounts = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean => {
  const of = (c: Readonly<Record<string, string>>) => JSON.stringify(linesOf(c).sort((x, y) => (x.itemId < y.itemId ? -1 : 1)));
  return of(a) === of(b);
};

/** A figure of a column whose head says the currency. */
export const amount = (minor: number): string => {
  const words = formatMoney(Math.abs(minor), '').trim();
  return minor < 0 ? `−${words}` : words;
};

/** The plural of the nouns containers go by. A name whose noun is not here is counted by its whole name. */
const PLURALS: readonly [RegExp, string][] = [
  [/harass$/i, 'harasse'],
  [/fass$/i, 'fässer'],
  [/(flasche|palette|kiste|kanne|wanne|tonne|trommel|klappe)$/i, '$1n'],
  [/box$/i, 'boxen'],
  [/(becher|behälter|container|kanister|eimer|rahmen|bidon|träger|zylinder)$/i, '$1'],
  [/kasten$/i, 'kästen'],
  [/korb$/i, 'körbe'],
  [/sack$/i, 'säcke'],
  [/tank$/i, 'tanks'],
  [/keg$/i, 'kegs'],
];

const nounOf = (name: string): string => name.trim().split(/\s+/)[0] ?? '';
function pluralOf(noun: string): string | null {
  for (const [pattern, plural] of PLURALS) {
    if (!pattern.test(noun)) continue;
    const made = noun.replace(pattern, plural);
    // «Harass» stays a noun with a capital when the whole word was the pattern.
    return /^\p{Lu}/u.test(noun) ? made.charAt(0).toLocaleUpperCase('de-CH') + made.slice(1) : made;
  }
  return null;
}

/**
 * «12 Harasse», «1 Fass»: the first word of the name says which container it is, as long as no other container shares it
 * («Harass 24er», «Harass 12er» are counted by their whole names).
 */
export function pieces(count: string, one: boolean, name: string, all: readonly string[]): string {
  const noun = nounOf(name);
  const plural = pluralOf(noun);
  const shared = all.some((other) => other !== name && nounOf(other) === noun);
  if (plural === null || shared) return `${count} ${name}`;
  return `${count} ${one ? noun : plural}`;
}
