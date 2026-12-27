/**
 * D243 R01 ka-book-view, ka-book-filter: the Kassenbuch as a READ of the journal. Every posted line on the Kasse's
 * ledger account is a row (a cash entry booked here, a payment on the Kasse, a reversal, a bank deposit booked
 * from the bank line, R02's differences, R03's takings): the ledger is the truth, R01's sidecar only adds the
 * reason, the party, the purpose and the Kassen number where the entry came through `book_cash_entry`.
 *
 * Columns: Datum, Belegnummer (the A02 number, or `K<n>` under `ledger.belegnummer_cash_series`), Text, Einnahme,
 * Ausgabe, Saldo (running, from the opening balance at the start of the period). The filters narrow the ROWS, never
 * the balance: the Saldo of a filtered row is still the Kasse's real running balance (a filtered list with its
 * own running sum would show a balance the Kasse never had). A G00 saved view supplies the filters by id.
 * §H-TENANT on every query.
 */
import { containsText } from '../../search/contains.js';
import type { WorkspaceContext } from '../../context.js';
import { entryPartners } from '../../ledger/journalFacts.js';
import { liveAllocation } from '../../payments/allocationLive.js';
import { entryTextFor } from '../../settlement/entryText.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { applySavedView } from '../../customization/views.js';
import { isRegisterRejection, resolveRegister } from '../registers.js';
import { cashBalanceAt, kasseMovements, negativeDays } from './balance.js';
import { bookToday } from '../../time/day.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface CashBookInput {
  registerId?: unknown;
  from?: unknown;
  to?: unknown;
  direction?: unknown;
  reasonId?: unknown;
  party?: unknown;
  text?: unknown;
  savedViewId?: unknown;
}

/** One part of a slip booked in parts (kasse-2). */
export interface CashBookPart {
  readonly amountMinor: number;
  readonly reasonCode: string | null;
  readonly reasonName: string | null;
  readonly accountNumber: string;
  readonly vatCode: string | null;
  readonly text: string | null;
}

/** An invoice or bill a cash payment settles (kasse-3). */
export interface CashBookSettles {
  readonly kind: 'document' | 'vendor_bill';
  readonly id: string;
  readonly number: string | null;
}

export interface CashBookRow {
  readonly entryId: string;
  readonly date: string;
  readonly belegNumber: string | null;
  readonly cashNumber: string | null;
  readonly text: string | null;
  readonly inMinor: number;
  readonly outMinor: number;
  readonly balanceMinor: number;
  readonly reasonCode: string | null;
  readonly reasonName: string | null;
  readonly party: string | null;
  readonly purpose: string | null;
  readonly eigenbeleg: boolean;
  readonly belegFileIds: readonly string[];
  readonly source: string;
  readonly reversesEntryId: string | null;
  readonly cashEntryId: string | null;
  /** The parts of a split slip, else empty. */
  readonly parts: readonly CashBookPart[];
  /** The invoices or bills a payment on the Kasse settles, else empty. */
  readonly settles: readonly CashBookSettles[];
}

function dayBefore(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function today(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

/** The FILTER_KEYS a saved view may carry for `cash_book`. */
/** The G00 entity kind a cash book saved view is stored under. */
export const CASH_BOOK_VIEW_KIND = 'journal_entry';

export const CASH_BOOK_FILTER_KEYS = ['registerId', 'from', 'to', 'direction', 'reasonId', 'party', 'text'] as const;

/** What the payments on this Kasse settle, by entry: each document only for a reader who may read it. */
function settledByEntry(ctx: WorkspaceContext, accountId: string, from: string, to: string): Map<string, CashBookSettles[]> {
  const out = new Map<string, CashBookSettles[]>();
  const kinds = [
    { kind: 'document', right: 'read_sales', table: 'document', number: 'number' },
    { kind: 'vendor_bill', right: 'read_books', table: 'vendor_bill', number: 'vendor_reference' },
  ] as const;
  for (const k of kinds) {
    if (!ctx.capabilities.assert(k.right).ok) continue;
    const rows = ctx.store.db
      .prepare(
        `SELECT DISTINCT p.journal_entry_id AS entryId, d.id, d.${k.number} AS number
           FROM payment p
           JOIN payment_allocation a ON a.payment_id = p.id AND a.workspace_id = p.workspace_id AND a.target_kind = ? AND ${liveAllocation('a')}
           JOIN ${k.table} d ON d.id = a.target_id AND d.workspace_id = a.workspace_id
          WHERE p.workspace_id = ? AND p.bank_account_id = ? AND p.date >= ? AND p.date <= ? AND p.journal_entry_id IS NOT NULL
          ORDER BY a.rowid`,
      )
      .all(k.kind, ctx.workspaceId, accountId, from, to) as { entryId: string; id: string; number: string | null }[];
    for (const r of rows) out.set(r.entryId, [...(out.get(r.entryId) ?? []), { kind: k.kind, id: r.id, number: r.number }]);
  }
  return out;
}

export function cashBook(ctx: WorkspaceContext, rawInput: CashBookInput): Result {
  let input: CashBookInput = rawInput;
  if (rawInput.savedViewId !== undefined && rawInput.savedViewId !== null && rawInput.savedViewId !== '') {
    if (typeof rawInput.savedViewId !== 'string') return err('invalid_input', { field: 'savedViewId' });
    // The G00 seam under the `journal_entry` kind: a cash book row IS a journal entry, and G00 has no kind of
    // its own for the cash book yet (an open point). Only the cash book's own filter keys are read.
    const applied = applySavedView(ctx, CASH_BOOK_VIEW_KIND, { ...rawInput, savedViewId: rawInput.savedViewId } as CashBookInput & { savedViewId: string });
    if (!applied.ok) return applied;
    const merged = applied.filter as unknown as Record<string, unknown>;
    input = Object.fromEntries(CASH_BOOK_FILTER_KEYS.filter((k) => merged[k] !== undefined).map((k) => [k, merged[k]])) as CashBookInput;
  }
  const regOrErr = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(regOrErr)) return regOrErr;
  const register = regOrErr;
  const to = input.to === undefined || input.to === null || input.to === '' ? today(ctx) : input.to;
  const from = input.from === undefined || input.from === null || input.from === '' ? `${String(to).slice(0, 4)}-01-01` : input.from;
  if (typeof from !== 'string' || !ISO_DATE.test(from)) return err('invalid_input', { field: 'from' });
  if (typeof to !== 'string' || !ISO_DATE.test(to)) return err('invalid_input', { field: 'to' });
  if (from > to) return err('invalid_range', { from, to });
  if (input.direction !== undefined && input.direction !== null && input.direction !== '' && input.direction !== 'in' && input.direction !== 'out') {
    return err('invalid_input', { field: 'direction' });
  }
  for (const f of ['reasonId', 'party', 'text'] as const) {
    const v = input[f];
    if (v !== undefined && v !== null && typeof v !== 'string') return err('invalid_input', { field: f });
  }

  const m = kasseMovements(ctx, register);
  const openingMinor = cashBalanceAt(ctx, register, dayBefore(from));
  const lines = ctx.store.db
    .prepare(
      `${m.with} SELECT e.id AS entry_id, e.date, e.description, e.source, e.reverses_entry_id,
              l.d, l.c,
              n.display AS number,
              c.id AS cash_id, c.cash_number, c.party, c.purpose, c.text AS cash_text, c.eigenbeleg, c.beleg_file_ids,
              r.code AS reason_code, r.name AS reason_name
         FROM ${m.rows} l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
         LEFT JOIN journal_entry_number n ON n.entry_id = e.id AND n.workspace_id = e.workspace_id
         LEFT JOIN cash_book_entry c ON c.entry_id = e.id AND c.workspace_id = e.workspace_id
         LEFT JOIN cash_reason r ON r.id = c.reason_id AND r.workspace_id = e.workspace_id
        WHERE e.status = 'posted' AND e.date >= ? AND e.date <= ?
        ORDER BY e.date, e.created_at, e.id, l.seq`,
    )
    .all(...m.args, ctx.workspaceId, from, to) as {
    entry_id: string;
    date: string;
    description: string | null;
    source: string;
    reverses_entry_id: string | null;
    d: number;
    c: number;
    number: string | null;
    cash_id: string | null;
    cash_number: number | null;
    party: string | null;
    purpose: string | null;
    cash_text: string | null;
    eigenbeleg: number | null;
    beleg_file_ids: string | null;
    reason_code: string | null;
    reason_name: string | null;
  }[];

  // One row per ENTRY (an entry with two lines on the Kasse nets into one).
  const byEntry = new Map<string, (typeof lines)[number] & { net: number }>();
  for (const l of lines) {
    const seen = byEntry.get(l.entry_id);
    if (seen === undefined) byEntry.set(l.entry_id, { ...l, net: l.d - l.c });
    else seen.net += l.d - l.c;
  }
  const partsOf = ctx.store.db.prepare(
    `SELECT p.amount_minor AS amountMinor, r.code AS reasonCode, r.name AS reasonName, a.number AS accountNumber, p.vat_code AS vatCode, p.text
       FROM cash_book_entry_part p
       JOIN account a ON a.id = p.counter_account_id AND a.workspace_id = p.workspace_id
       LEFT JOIN cash_reason r ON r.id = p.reason_id AND r.workspace_id = p.workspace_id
      WHERE p.workspace_id = ? AND p.cash_entry_id = ? ORDER BY p.seq`,
  );
  const settled = settledByEntry(ctx, register.ledgerAccountId, from, to);
  const partners = entryPartners(ctx, [...byEntry.values()].filter((e) => e.party === null).map((e) => e.entry_id));
  const series = getSetting<boolean>(ctx, 'ledger.belegnummer_cash_series');
  const textFor = entryTextFor(ctx);
  let running = openingMinor;
  const all: CashBookRow[] = [];
  let totalIn = 0;
  let totalOut = 0;
  for (const e of byEntry.values()) {
    running += e.net;
    const inMinor = e.net > 0 ? e.net : 0;
    const outMinor = e.net < 0 ? -e.net : 0;
    totalIn += inMinor;
    totalOut += outMinor;
    const parts = e.cash_id === null ? [] : (partsOf.all(ctx.workspaceId, e.cash_id) as unknown as CashBookPart[]);
    const settles = settled.get(e.entry_id) ?? [];
    const cashNumber = e.cash_number === null ? null : `K${e.cash_number}`;
    all.push({
      entryId: e.entry_id,
      date: e.date,
      belegNumber: series && cashNumber !== null ? cashNumber : e.number,
      cashNumber,
      text: e.cash_text ?? textFor(e.entry_id, e.description),
      inMinor,
      outMinor,
      balanceMinor: running,
      reasonCode: e.reason_code,
      // A slip of several Gründe names them all; the code stays empty, because no one Grund is the entry's.
      reasonName: e.reason_name ?? ([...new Set(parts.map((p) => p.reasonName).filter((n) => n !== null))].join(', ') || null),
      // MWST-Info 16 Ziff. 1.6.3: from whom and what for. A payment says both through its own record.
      party: e.party ?? partners.get(e.entry_id) ?? null,
      purpose: e.purpose ?? (settles.map((s) => s.number).filter((n) => n !== null).join(', ') || null),
      eigenbeleg: e.eigenbeleg === 1,
      belegFileIds: e.beleg_file_ids === null ? [] : (JSON.parse(e.beleg_file_ids) as string[]),
      source: e.source,
      reversesEntryId: e.reverses_entry_id,
      cashEntryId: e.cash_id,
      parts,
      settles,
    });
  }

  const dir = input.direction;
  const reasonRef = typeof input.reasonId === 'string' && input.reasonId !== '' ? input.reasonId : null;
  const partyQ = typeof input.party === 'string' && input.party.trim() !== '' ? input.party.trim().toLowerCase() : null;
  const textQ = typeof input.text === 'string' && input.text.trim() !== '' ? input.text.trim().toLowerCase() : null;
  const rows = all.filter((r) => {
    if (dir === 'in' && r.inMinor === 0) return false;
    if (dir === 'out' && r.outMinor === 0) return false;
    if (reasonRef !== null && r.reasonCode !== reasonRef && !r.parts.some((p) => p.reasonCode === reasonRef)) return false;
    if (partyQ !== null && !containsText((r.party ?? '').toLowerCase(), partyQ)) return false;
    if (textQ !== null && ![r.text, r.purpose, r.party, r.reasonName, ...r.parts.map((p) => p.text)].some((s) => containsText((s ?? '').toLowerCase(), textQ))) return false;
    return true;
  });
  const columns = getSetting<string>(ctx, 'cash.book_columns') === 'compact'
    ? ['date', 'belegNumber', 'text', 'inMinor', 'outMinor', 'balanceMinor']
    : ['date', 'belegNumber', 'text', 'inMinor', 'outMinor', 'balanceMinor', 'reasonName', 'party'];
  return ok({
    register: { id: register.id, name: register.name, currency: register.currency, ledgerAccountNumber: register.ledgerAccountNumber, implicit: register.implicit },
    from,
    to,
    openingMinor,
    closingMinor: running,
    totalInMinor: totalIn,
    totalOutMinor: totalOut,
    columns,
    rows,
    filtered: rows.length !== all.length,
    negativeDays: negativeDays(ctx, register, from, to).length,
  });
}

/** ka-rep-negative-days: the days in a period a Kasse closed below zero. */
export function cashNegativeDays(ctx: WorkspaceContext, input: { registerId?: unknown; from?: unknown; to?: unknown }): Result {
  const regOrErr = resolveRegister(ctx, input.registerId);
  if (isRegisterRejection(regOrErr)) return regOrErr;
  const to = input.to === undefined || input.to === null || input.to === '' ? today(ctx) : input.to;
  const from = input.from === undefined || input.from === null || input.from === '' ? `${String(to).slice(0, 4)}-01-01` : input.from;
  if (typeof from !== 'string' || !ISO_DATE.test(from)) return err('invalid_input', { field: 'from' });
  if (typeof to !== 'string' || !ISO_DATE.test(to)) return err('invalid_input', { field: 'to' });
  if (from > to) return err('invalid_range', { from, to });
  const days = negativeDays(ctx, regOrErr, from, to);
  return ok({ registerId: regOrErr.id, from, to, days, count: days.length });
}
