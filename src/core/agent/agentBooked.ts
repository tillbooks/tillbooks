/**
 * WHAT THE AGENT BOOKED WITHOUT A YES (owner pick u3, 23.12.2026): the row «Vom Agenten gebucht» of the Übersicht.
 *
 * WHICH BOOKINGS. A posted entry whose `created_by` is a governed seat (`isGovernedSeat`: the agent, a member of kind
 * agent, a token): the one fact the journal holds about who booked. An approval replays as the approving PERSON, so an
 * approved Vorschlag is never here; one the agent released under the owner's standing grant is, because nobody looked at
 * it; one released on the owner's word is not, because the word was the yes. What a rule books by itself runs as the
 * person who switched it on and stands in Pendenzen's own card (`autobook_digest`), not here.
 *
 * GONE is what was taken back: an entry with a posted reversal, and a reversal whose entry is of this list too.
 *
 * NOTHING IS GUESSED. `look` says only what the book holds: the entry carries an open mark (`flag_entry`), or it needs a
 * receipt by the Bank list's own rule and has none. An entry a person signed off (`approve_entry`, «In Ordnung») asks
 * for no look. An amount has a direction only when money moved: the sum of its lines on the money accounts.
 *
 * Read only, tenant-bound, and the texts pass the payer rule every reader of a journal text passes (`entryTextFor`).
 */
import type { WorkspaceContext } from '../context.js';
import { bankDecisionOf } from './bankDecision.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isGovernedSeat } from '../access/capability.js';
import { listMoneyAccounts } from '../cash/book/moneyAccounts.js';
import { reversalOwnerOf } from '../ledger/reverseEntry.js';
import { entryTextFor } from '../settlement/entryText.js';
import { counterpartyOf, entriesNeedingReceipt } from '../vat/dueExtension.js';
import { draftHistoryOf } from './draftHistory.js';

/** One read lists this many bookings at most; the counts and the sum always cover all of them. */
export const AGENT_BOOKED_MAX = 200;
/** Without `since`: the last day. */
const DEFAULT_HOURS = 24;
const INSTANT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

export interface AgentBookedInput {
  since?: unknown;
}

export type AgentBookedLook = { code: 'flagged'; text: string | null } | { code: 'no_receipt' };

export interface AgentBookedLine {
  accountId: string;
  number: string;
  name: string;
  debitMinor: number;
  creditMinor: number;
}

export interface AgentBooking {
  /** Every entry of the booking: one, or the two a bank line in another currency posts. */
  entryIds: string[];
  /** The bank line it books, else null: its receipts may hang there. */
  bankTxnId: string | null;
  date: string;
  bookedAt: string;
  party: string | null;
  text: string | null;
  /** The accounts that are no money account, the largest first (all of them when no other is touched). */
  accounts: { number: string; name: string }[];
  /** In the book's currency. Signed when money moved (out is negative); else the booking's amount. */
  amountMinor: number;
  moved: 'in' | 'out' | null;
  look: AgentBookedLook[];
  /**
   * The verb that takes it back: `reverse_entry` and `reopen_bank_line` go through `undo_bookings`, any other in its own
   * place. Null for a reversal: the journal would stand again without what hung on the booking (`undoBookings.ts`).
   */
  wayBack: string | null;
  lines: AgentBookedLine[];
}

export type AgentBookedOk = {
  since: string;
  until: string;
  currency: string;
  count: number;
  /** Every booking's amount, added without a sign. */
  volumeMinor: number;
  /** `in` or `out` when every booking moved money that way; else null. */
  direction: 'in' | 'out' | null;
  lookCount: number;
  /** False: `bookings` holds the newest AGENT_BOOKED_MAX only. */
  complete: boolean;
  bookings: AgentBooking[];
};

interface EntryRow {
  id: string;
  date: string;
  description: string | null;
  created_by: string;
  created_at: string;
  reverses_entry_id: string | null;
}

/** The entries an approval on the owner's word posted since then: whatever its stored answer names. */
function onOwnerWord(ctx: WorkspaceContext, since: string): Set<string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT result_json, history_json FROM agent_action
        WHERE workspace_id = ? AND status = 'executed' AND resolved_at >= ? AND history_json LIKE '%decided_on_owner_word%'`,
    )
    .all(ctx.workspaceId, since) as { result_json: string | null; history_json: string | null }[];
  const named = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') named.add(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  for (const row of rows) {
    if (row.result_json === null || !draftHistoryOf(row.history_json).some((e) => e.event === 'decided_on_owner_word')) continue;
    try {
      walk(JSON.parse(row.result_json));
    } catch {
      // An unreadable answer names nothing: its entries stay in the list, where a person sees them.
    }
  }
  return named;
}

export function agentBooked(ctx: WorkspaceContext, input: AgentBookedInput = {}): Result<AgentBookedOk> {
  const now = ctx.clock.now();
  if (input.since !== undefined && (typeof input.since !== 'string' || !INSTANT.test(input.since) || Number.isNaN(Date.parse(input.since)))) {
    return err('invalid_input', { field: 'since', expected: 'an ISO date or instant (2026-12-22 or 2026-12-22T18:04:00Z)' });
  }
  const since = new Date(input.since === undefined ? Date.parse(now) - DEFAULT_HOURS * 3_600_000 : Date.parse(input.since as string)).toISOString();
  const db = ctx.store.db;
  const base = db.prepare('SELECT base_currency AS c FROM workspace WHERE id = ?').get(ctx.workspaceId) as { c: string };

  const rows = db
    .prepare(
      `SELECT e.id, e.date, e.description, e.created_by, e.created_at, e.reverses_entry_id FROM journal_entry e
        WHERE e.workspace_id = ? AND e.status = 'posted' AND e.created_at >= ? AND e.created_by IS NOT NULL
        ORDER BY e.created_at DESC, e.rowid DESC`,
    )
    .all(ctx.workspaceId, since) as EntryRow[];
  const seat = new Map<string, boolean>();
  const governed = (actor: string): boolean => {
    if (!seat.has(actor)) seat.set(actor, isGovernedSeat(ctx.store, actor));
    return seat.get(actor) === true;
  };
  const said = onOwnerWord(ctx, since);
  const own = rows.filter((e) => governed(e.created_by) && !said.has(e.id));
  const ownIds = new Set(own.map((e) => e.id));
  const reverses = db.prepare('SELECT reverses_entry_id AS id FROM journal_entry WHERE workspace_id = ? AND id = ?');
  /** A reversal of the agent's own entry leaves nothing to look at; one that takes back a REVERSAL stands the booking up again. */
  const takesOwnBack = (e: EntryRow): boolean => {
    let steps = 0;
    for (let at = e.reverses_entry_id; at !== null; at = (reverses.get(ctx.workspaceId, at) as { id: string | null } | undefined)?.id ?? null) steps += 1;
    return steps % 2 === 1 && ownIds.has(e.reverses_entry_id as string);
  };
  const reversed = db.prepare("SELECT 1 FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' LIMIT 1");
  const standing = own.filter((e) => reversed.get(ctx.workspaceId, e.id) === undefined && !takesOwnBack(e));

  const money = new Set(listMoneyAccounts(ctx).map((a) => a.id));
  const linesOf = db.prepare(
    `SELECT l.account_id AS accountId, a.number, a.name, l.base_debit_minor AS debitMinor, l.base_credit_minor AS creditMinor
       FROM journal_line l JOIN account a ON a.id = l.account_id AND a.workspace_id = ?
      WHERE l.entry_id = ? ORDER BY l.rowid`,
  );

  // The entries of one bank-line decision are one booking.
  const booked = new Map<string, { line: string | null; entries: EntryRow[]; lines: AgentBookedLine[] }>();
  for (const e of standing) {
    const link = bankDecisionOf(ctx, e.id, true);
    const key = link === undefined ? `entry ${e.id}` : `line ${link.link}`;
    const at = booked.get(key) ?? { line: link?.line ?? null, entries: [], lines: [] };
    at.entries.push(e);
    at.lines.push(...(linesOf.all(ctx.workspaceId, e.id) as AgentBookedLine[]));
    booked.set(key, at);
  }

  const ids = standing.map((e) => e.id);
  const wants = new Set(entriesNeedingReceipt(ctx, ids));
  const mark = db.prepare(
    `SELECT status, comment FROM entry_review WHERE workspace_id = ? AND entry_id = ? AND kind <> 'comment' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  );
  const textOf = entryTextFor(ctx);
  // A name and a bank line are read from the sales side, so they need its right (the fence of `journalFacts.ts`).
  const maySee = ctx.capabilities.assert('read_sales').ok;

  let volumeMinor = 0;
  let lookCount = 0;
  const moves = new Set<'in' | 'out' | null>();
  const bookings: AgentBooking[] = [];
  for (const { line, entries, lines } of booked.values()) {
    const [first] = entries;
    if (first === undefined) continue;
    const net = lines.reduce((sum, l) => sum + (money.has(l.accountId) ? l.debitMinor - l.creditMinor : 0), 0);
    const total = Math.max(...entries.map((e) => (linesOf.all(ctx.workspaceId, e.id) as AgentBookedLine[]).reduce((sum, l) => sum + l.debitMinor, 0)));
    const moved = net === 0 ? null : net > 0 ? 'in' : 'out';
    const amountMinor = moved === null ? total : net;
    volumeMinor += Math.abs(amountMinor);
    moves.add(moved);

    const states = entries.map((e) => ({ id: e.id, mark: mark.get(ctx.workspaceId, e.id) as { status: string; comment: string | null } | undefined }));
    const look: AgentBookedLook[] = [];
    if (!states.every((s) => s.mark?.status === 'approved')) {
      const flagged = states.find((s) => s.mark?.status === 'flagged');
      if (flagged !== undefined) look.push({ code: 'flagged', text: flagged.mark?.comment ?? null });
      if (states.some((s) => s.mark?.status !== 'approved' && wants.has(s.id))) look.push({ code: 'no_receipt' });
    }
    if (look.length > 0) lookCount += 1;
    if (bookings.length >= AGENT_BOOKED_MAX) continue;

    const others = lines.filter((l) => !money.has(l.accountId));
    const named = (others.length > 0 ? others : lines).slice().sort((a, b) => b.debitMinor + b.creditMinor - a.debitMinor - a.creditMinor);
    const withheld = entries.some((e) => textOf(e.id, e.description) !== e.description);
    bookings.push({
      entryIds: entries.map((e) => e.id),
      bankTxnId: maySee ? line : null,
      date: first.date,
      bookedAt: first.created_at,
      party: withheld || !maySee ? null : (entries.map((e) => counterpartyOf(ctx, e.id)).find((name) => name !== null) ?? null),
      text: textOf(first.id, first.description),
      accounts: [...new Map(named.map((l) => [l.number, { number: l.number, name: l.name }])).values()],
      amountMinor,
      moved,
      look,
      wayBack: entries.some((e) => e.reverses_entry_id !== null) ? null : (entries.map((e) => reversalOwnerOf(ctx, e.id)?.verb).find((verb) => verb !== undefined) ?? 'reverse_entry'),
      lines,
    });
  }
  const [direction] = moves.size === 1 ? [...moves] : [null];
  return ok<AgentBookedOk>({
    since,
    until: now,
    currency: base.c,
    count: booked.size,
    volumeMinor,
    direction: direction ?? null,
    lookCount,
    complete: booked.size <= AGENT_BOOKED_MAX,
    bookings,
  });
}
