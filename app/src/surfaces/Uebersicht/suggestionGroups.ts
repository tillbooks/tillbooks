/**
 * D261 (owner, 04.12.2026, UI pass 03.12 pick A "Gruppiert"): the model of the grouped Vorschläge card. Pure: which
 * group a Vorschlag falls in, the groups in the mockup's order, their sums, how many rows a group shows, and which
 * ticked rows the batch may approve or reject.
 *
 *  - THE GROUPS, in the mockup's order: Ausgaben and Einnahmen (a decision on a bank line, by the line's sign),
 *    Auszahlungen (a payout booked with its parts), Belege zuordnen, Mahnungen, MWST-Abrechnungen. A Vorschlag of any
 *    other kind goes to a last group, Übrige, so nothing the flat list showed is lost. Every Vorschlag is in exactly
 *    ONE group (`kindOf` is a function of the item), so a tick on two groups can never name one id twice.
 *  - THE SELECTION mirrors Pendenzen (`Attention.tsx`, `batchApprovable` / `rejectable` / `selectable`) and /agent
 *    (`Vorschlaege.tsx`, `tickable`) over the card's own read (`list_drafted_actions`): Freigeben (n) takes only what
 *    the ENGINE marked batchable (a decision on a bank line, unchanged since the proposal), never under
 *    `attention.approval_batch_mode = single`, never the person's own proposal, only for a person who may decide.
 *    Ablehnen (n) takes every ticked row the person may reject. A setting Vorschlag (D202) is decided one at a time in
 *    its row and has no tick. The engine checks all of it again per id: this only decides what the Studio sends.
 */
import type { VorschlagItem } from '../Agent/vorschlagView';
import { payoutRefOf } from '../Attention/payoutRule';

/** The groups, in the mockup's order; `other` is the card's own last group (nothing is lost). */
export const SUGGESTION_KINDS = ['out', 'in', 'po', 'doc', 'dun', 'vat', 'other'] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

/** The decisions on a bank line (Pendenzen's `BANK_LINE_TOOLS`): Ausgaben or Einnahmen by the line's sign. */
const BANK_LINE_TOOLS: ReadonlySet<string> = new Set(['book_bank_line', 'ignore_bank_line', 'confirm_match', 'create_entry_for_txn']);
const PAYOUT_TOOLS: ReadonlySet<string> = new Set(['book_settlement_payout']);
const BELEG_TOOLS: ReadonlySet<string> = new Set(['attach_receipt', 'files_link', 'files_new_version']);
const DUNNING_TOOLS: ReadonlySet<string> = new Set(['propose_dunning_run', 'issue_dunning_run', 'send_dunning_run', 'discard_dunning_run', 'dunning_run_edit', 'dunning_run_exclude', 'dunning_fee_reverse']);
const VAT_TOOLS: ReadonlySet<string> = new Set(['vat_mark_filed']);

/**
 * The MWST accounts of the KMU chart (Vorsteuer 1170/1171, Umsatzsteuer 2200/2201, and the free numbers beside them up
 * to 1175 and 2205): a bank line booked only to these is a VAT payment or refund (an Einfuhrsteuer, the ESTV's
 * settlement), so it belongs to the MWST group (D261 fix 1). 1176 and 2206 are the Verrechnungssteuer, never MWST.
 */
export function isVatAccountNumber(number: string | null | undefined): boolean {
  return typeof number === 'string' && /^(117[0-5]|220[0-5])$/.test(number.trim());
}

/**
 * The group of one Vorschlag. `direction` is the row's own (`rowFacts`): money in or out on a bank line. `vatBooking`:
 * every account the bank line books is a MWST account (`isVatAccountNumber`), so the line is a MWST matter.
 */
export function kindOf(item: Pick<VorschlagItem, 'actionTool' | 'payload'>, direction: 'in' | 'out' | null, vatBooking = false): SuggestionKind {
  const tool = item.actionTool;
  if (PAYOUT_TOOLS.has(tool)) return 'po';
  if (BANK_LINE_TOOLS.has(tool)) {
    if (payoutRefOf(item) !== null) return 'po';
    if (vatBooking) return 'vat';
    return direction === 'in' ? 'in' : 'out';
  }
  if (BELEG_TOOLS.has(tool)) return 'doc';
  if (DUNNING_TOOLS.has(tool)) return 'dun';
  if (VAT_TOOLS.has(tool)) return 'vat';
  return 'other';
}

/**
 * D261 fix 1: the Pendenzen items that are not Vorschläge but belong on the card, by their queue: a proposed Mahnlauf
 * ("Mahnlauf bereit zum Ausstellen") under Mahnungen, a due step of a MWST-Periode checklist under MWST. Any other
 * item stays on Pendenzen alone (null).
 */
export function kindOfPendenz(item: { queueId: string; subtitleParams?: Readonly<Record<string, string | number>> }): SuggestionKind | null {
  if (item.queueId === 'dunning_run') return 'dun';
  if (item.queueId === 'checklist_items_due' && item.subtitleParams?.checklistKind === 'vat_period') return 'vat';
  return null;
}

/** The Pendenzen queues the card reads beside its Vorschläge (`kindOfPendenz`). */
export const CARD_PENDENZ_QUEUES = ['dunning_run', 'checklist_items_due'] as const;

/**
 * D261 (the pick's order, `finish` in the mockup): the newest row first by its own date (`yyyy-mm-dd`, the bank line's
 * date, else the proposal's), the same day by name; the engine lists pending Vorschläge oldest first. A row without a
 * date goes last. Stable: two rows alike keep the list's order.
 */
export function newestFirst<T>(rows: readonly T[], dateOf: (row: T) => string | null, nameOf: (row: T) => string): T[] {
  return rows
    .map((row, index) => ({ row, index, date: dateOf(row) ?? '', name: nameOf(row) }))
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.name !== b.name ? a.name.localeCompare(b.name, 'de-CH') : a.index - b.index))
    .map((x) => x.row);
}

export interface SuggestionGroup<T> {
  kind: SuggestionKind;
  items: T[];
}

/** The groups in their order, each with its items in the list's order; an empty group is left out. */
export function groupSuggestions<T>(items: readonly T[], kindOfItem: (item: T) => SuggestionKind): SuggestionGroup<T>[] {
  const by = new Map<SuggestionKind, T[]>(SUGGESTION_KINDS.map((k) => [k, []]));
  for (const item of items) by.get(kindOfItem(item))?.push(item);
  return SUGGESTION_KINDS.map((kind) => ({ kind, items: by.get(kind) ?? [] })).filter((g) => g.items.length > 0);
}

/** A group's signed money, per currency (sorted by its code), over the rows that carry an amount. */
export function groupSums(rows: readonly { amountMinor: number | null; currency: string }[]): { currency: string; minor: number }[] {
  const sums = new Map<string, number>();
  for (const r of rows) {
    if (r.amountMinor === null || !Number.isFinite(r.amountMinor) || r.currency === '') continue;
    sums.set(r.currency, (sums.get(r.currency) ?? 0) + r.amountMinor);
  }
  return [...sums.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, minor]) => ({ currency, minor }));
}

/** At least this wide (the 1920 screen), `overview.suggestion_rows = fill` shows 10 rows a group; else 8. */
export const WIDE_SCREEN_PX = 1920;

/** How many rows a group shows before "Weitere n" (`overview.suggestion_rows`); on a phone at most 5. */
export function rowsPerGroup(pref: string | undefined, wide: boolean, phone = false): number {
  const n = pref === '5' ? 5 : pref === '10' ? 10 : wide ? 10 : 8;
  return phone ? Math.min(n, 5) : n;
}

/** Who decides, for the selection: the batch mode, whether the person may decide, and the person's own actor. */
export interface DecideContext {
  batchMode: 'tick' | 'single' | 'all_with_confirm';
  canDecide: boolean;
  actor: string | null;
}

type Decidable = Pick<VorschlagItem, 'actor' | 'status' | 'batchable' | 'changedSinceProposal' | 'setting'>;

const own = (item: Decidable, ctx: DecideContext) => ctx.actor !== null && item.actor === ctx.actor;

/** A row the batch may APPROVE: the engine's batchable, unchanged, not under `single`, not the person's own. */
export function batchApprovable(item: Decidable, ctx: DecideContext): boolean {
  return ctx.batchMode !== 'single' && ctx.canDecide && item.status === 'pending' && item.batchable === true && item.changedSinceProposal !== true && !own(item, ctx);
}

/** A row the batch may REJECT: pending, the person may decide, not their own. */
export function batchRejectable(item: Decidable, ctx: DecideContext): boolean {
  return ctx.canDecide && item.status === 'pending' && !own(item, ctx);
}

/** A row with a tick (D202: a setting Vorschlag is decided one at a time in its row). */
export function selectable(item: Decidable, ctx: DecideContext): boolean {
  return item.setting === undefined && (batchApprovable(item, ctx) || batchRejectable(item, ctx));
}

/**
 * The ids ONE press sends: the ticked rows that pass `pass`, in the list's order, each id once. Whatever the ticks
 * hold, an id that is not in `items` (it left the list) is never sent.
 */
export function idsToSend<T extends { actionId: string }>(items: readonly T[], ticked: ReadonlySet<string>, pass: (item: T) => boolean): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!ticked.has(item.actionId) || seen.has(item.actionId) || !pass(item)) continue;
    seen.add(item.actionId);
    out.push(item.actionId);
  }
  return out;
}

/**
 * Does approving this decision MINT a journal entry? The ENGINE's answer (`posts` on a batchable row of
 * `list_drafted_actions`, the same `postsEntry` as Pendenzen's `attention_list`), never re-derived here: a payment run
 * already paid books nothing, and only the engine knows (critic D261, re-critic #1). An engine that says nothing counts
 * as not booking, so the money beside Freigeben (n) never claims a booking it cannot prove.
 */
export function postsEntry(item: Pick<VorschlagItem, 'posts'>): boolean {
  return item.posts === true;
}
