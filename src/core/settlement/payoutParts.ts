/**
 * THE PARTS OF A PAYOUT ENTRY (A42 section 16, 23.12.2026).
 *
 * Under `settlement.book_with_bank_line` `breakdown` (the default) and `members_via_clearing` the import books nothing: the
 * bank line of a payout books its events, several in one entry, and `settlement_event_override.entry_id` ties them to it
 * (`payoutBreakdown.ts`, `markBookedMembers`). This reads such an entry back into one part per event, so the turnover
 * reads know its sales, fees and payer as they know an entry of the import.
 *
 * THE AMOUNTS ARE THE BOOKED LINES'. The plan writes per event one line on the event's account and, when that line states
 * VAT, one VAT line of exactly that amount (`linesFor`); one more line carries the bank or the clearing account. The feed
 * says what an event is and who paid, and what its lines add up to, as it stated it when the entry was booked
 * (`amendments_seen`).
 *
 * WHICH LINES ARE AN EVENT'S IS READ FROM WHAT IS STORED, NEVER FROM A LINE'S PLACE (26.12.2026). A book restored by
 * betas 7 to 11 holds the lines of an entry sorted by account, and its overrides sorted by event id, so neither a line's
 * nor an event's place says anything there. `readLayout` pairs every line that states VAT with the VAT line of its
 * amount, sets aside the one line that balances the entry on the source's clearing account, and gives each event the
 * lines whose sum, net and VAT are the ones it stated. Lines equal in account, amounts
 * and tax code are one and the same to every figure, so it does not matter which of them an event gets. Where two events
 * state the same amounts on different accounts or tax codes, the book does not record which is which: they are matched
 * in a fixed order of stored fields and their parts say `unsure`. The sums of the entry, per account and per tax code,
 * are the lines' and hold either way. The parts stand in the order of the events' day and id.
 *
 * An entry whose lines do not add up to its events this way (nothing in TILL writes one) stays whole and says why
 * (`unread`): its source is known, its events are not told apart, and no sale is counted from it. What reached the bank
 * is the line the bank line claimed (`bank_line_claim`, kept after a reopening), so a bank account given another ledger
 * account later changes nothing.
 *
 * A reversal is read the same way with the sides turned, on its own lines.
 *
 * An entry the import booked (`settlement_event`) is its event's whole, so it is never read here as well.
 *
 * Pure reads, §H-TENANT on every query. No index names the entry of an override, so the booked entries are read in
 * one pass per window. CROSS JOIN pins the join order (no ANALYZE runs here).
 */

import type { WorkspaceContext } from '../context.js';
import { accountsEverNamed, clearingAccountsEver, clearingListOf } from './clearingDays.js';
import { clearingAccountsNoted, NOT_TAKEN_BACK } from './clearingMoney.js';
import { foldStated, restatementsOf } from './restated.js';
import type { StatedFigures } from './restated.js';
import { PAYOUT_KINDS } from './revenueAccounts.js';

/** One posted line. */
export interface PartLine {
  id: string;
  accountId: string;
  number: string;
  name: string;
  type: string;
  debitMinor: number;
  creditMinor: number;
  taxCode: string | null;
  statesVat: boolean;
}

export interface PayoutPart {
  /** The event this part books; null for an entry that stays whole and for the line on the bank. */
  event: { id: string; kind: string; refsJson: string | null; counterparty: string | null } | null;
  /** `bank`: what reached the bank account, the payout itself. */
  role: 'event' | 'bank' | 'whole';
  lines: PartLine[];
  /** True when another event of the entry states the same amounts on another account or tax code: the book does not record which of them these lines are. */
  unsure: boolean;
}

/** Why an entry stays whole: the feed never showed one of its events, or its lines do not add up to what its events stated. */
export type PayoutUnread = 'event_unknown' | 'lines_not_the_plans';

export interface PayoutEntry {
  id: string;
  date: string;
  source: string;
  reverses: string | null;
  system: string;
  processor: string;
  parts: PayoutPart[];
  /** Null when every event has its part; else why the entry is read whole. */
  unread: PayoutUnread | null;
}

interface BookedEvent {
  root: string;
  system: string;
  processor: string;
  id: string;
  refs: string | null;
  payer: string | null;
  /** What the feed stated when the entry was booked; null when it never showed the event. */
  stated: StatedFigures | null;
}

/** Every posted entry of the window that a payout plan booked with its events (never a sale that paid an invoice, §2b, nor a sale or a payout a person linked: a plan marks its parts, never the payout itself), and every reversal of one. */
export function payoutEntriesOf(ctx: WorkspaceContext, from: string, to: string): PayoutEntry[] {
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const booked = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT o.entry_id AS id FROM settlement_event_override o
            WHERE o.workspace_id = @ws AND o.entry_id IS NOT NULL AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK}
              AND NOT EXISTS (SELECT 1 FROM settlement_event s WHERE s.workspace_id = @ws AND s.entry_id = o.entry_id)
              AND NOT EXISTS (SELECT 1 FROM payment p WHERE p.workspace_id = @ws AND p.journal_entry_id = o.entry_id)
              AND NOT EXISTS (SELECT 1 FROM settlement_booking b WHERE b.workspace_id = @ws AND b.source_system = o.source_system AND b.source_processor = o.source_processor
                               AND b.event_id = o.event_id AND b.entry_id = o.entry_id AND b.made_by = 'hand')`,
        )
        .all({ ws }) as { id: string }[]
    ).map((r) => r.id),
  );
  if (booked.size === 0) return [];
  const window = db
    .prepare(
      `SELECT id, date, source, reverses_entry_id AS reverses FROM journal_entry
        WHERE workspace_id = ? AND status = 'posted' AND source != 'close' AND date >= ? AND date <= ?
          AND (reverses_entry_id IS NOT NULL OR id IN (SELECT value FROM json_each(?)))
        ORDER BY date, id`,
    )
    .all(ws, from, to, JSON.stringify([...booked])) as { id: string; date: string; source: string; reverses: string | null }[];
  const above = db.prepare('SELECT reverses_entry_id AS reverses FROM journal_entry WHERE workspace_id = ? AND id = ?');
  /** The booked entry an entry goes back to, and how many reversals lie between: an odd number turns the sides. */
  const rootOf = (id: string, reverses: string | null): { root: string; turned: boolean } | null => {
    let at = id;
    for (let up = reverses, i = 0; i < 64; i += 1) {
      if (booked.has(at)) return { root: at, turned: i % 2 === 1 };
      if (up === null) return null;
      at = up;
      up = (above.get(ws, at) as { reverses: string | null } | undefined)?.reverses ?? null;
    }
    return null;
  };
  const found = window.flatMap((e) => {
    const at = rootOf(e.id, e.reverses);
    return at === null ? [] : [{ ...e, ...at }];
  });
  if (found.length === 0) return [];

  const roots = JSON.stringify([...new Set(found.map((e) => e.root))]);
  const events = new Map<string, BookedEvent[]>();
  const restated = new Map<string, ReturnType<typeof restatementsOf>>();
  for (const r of db
    .prepare(
      `SELECT o.entry_id AS root, o.source_system AS system, o.source_processor AS processor, o.event_id AS id, o.amendments_seen AS seen, f.refs_json AS refs, f.counterparty AS payer,
              f.kind, f.day, f.amount_minor AS amountMinor, f.net_minor AS netMinor, f.vat_minor AS vatMinor
         FROM settlement_event_override o
         LEFT JOIN settlement_feed_event f ON f.workspace_id = o.workspace_id AND f.source_system = o.source_system
              AND f.source_processor = o.source_processor AND f.event_id = o.event_id
        WHERE o.workspace_id = @ws AND o.entry_id IN (SELECT value FROM json_each(@roots)) AND o.resolution = 'handled_outside' AND ${NOT_TAKEN_BACK}`,
    )
    .all({ ws, roots }) as (Omit<BookedEvent, 'stated'> & { seen: number } & { [K in keyof StatedFigures]: StatedFigures[K] | null })[]) {
    const { root, system, processor, id, refs, payer, seen, kind, day, amountMinor, netMinor, vatMinor } = r;
    let stated: StatedFigures | null = null;
    if (kind !== null && day !== null && amountMinor !== null && netMinor !== null) {
      const source = JSON.stringify([system, processor]);
      const changes = restated.get(source) ?? restatementsOf(ctx, system, processor);
      restated.set(source, changes);
      stated = foldStated({ kind, day, amountMinor, netMinor, vatMinor }, (changes.get(id) ?? []).slice(0, seen));
    }
    const list = events.get(root) ?? [];
    list.push({ root, system, processor, id, refs, payer, stated });
    events.set(root, list);
  }
  // By day and id, which the book keeps; the place of an override row is not kept by every restore.
  for (const list of events.values()) list.sort((x, y) => cmp(x.stated?.day ?? '', y.stated?.day ?? '') || cmp(x.id, y.id));
  // A payout a person linked, by the kind stated when it was linked: that entry is a payout like any other by hand, not one with parts.
  const withParts = found.filter((e) => (events.get(e.root) ?? []).some((x) => x.stated === null || !PAYOUT_KINDS.has(x.stated.kind)));

  const lines = new Map<string, ReadLine[]>();
  for (const l of db
    .prepare(
      `SELECT l.entry_id AS entry, l.id, a.id AS accountId, a.number, a.name, a.type, l.base_debit_minor AS debitMinor, l.base_credit_minor AS creditMinor,
              l.tax_code AS taxCode, COALESCE(l.tax_amount_minor, 0) AS tax
         FROM json_each(?) w
        CROSS JOIN journal_entry e ON e.id = w.value AND e.workspace_id = ?
        CROSS JOIN journal_line l ON l.entry_id = e.id
        CROSS JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        ORDER BY l.entry_id, l.rowid`,
    )
    .all(JSON.stringify([...new Set(withParts.flatMap((e) => [e.id, e.root]))]), ws) as (Omit<PartLine, 'statesVat'> & { entry: string; tax: number })[]) {
    const { entry, tax, ...line } = l;
    const list = lines.get(entry) ?? [];
    list.push({ ...line, statesVat: tax !== 0, taxMinor: Math.abs(tax) });
    lines.set(entry, list);
  }
  // The line a bank line claimed, by what it is: its account and its two sides. A reversal carries it with the sides turned.
  const claimed = db
    .prepare(
      `SELECT c.entry_id AS root, l.account_id AS accountId, l.base_debit_minor AS debitMinor, l.base_credit_minor AS creditMinor
         FROM bank_line_claim c JOIN journal_line l ON l.id = c.journal_line_id AND l.entry_id = c.entry_id
        WHERE c.workspace_id = ? AND c.entry_id IN (SELECT value FROM json_each(?))`,
    )
    .all(ws, roots) as { root: string; accountId: string; debitMinor: number; creditMinor: number }[];
  const vatAccountOf = vatAccountsByCode(ctx);
  const clearingOf = clearingAccountsOf(ctx, [...new Set(withParts.map((e) => e.root))]);

  return withParts.map((e) => {
    const own = events.get(e.root) as BookedEvent[];
    const first = own[0] as BookedEvent;
    const mine = lines.get(e.id) ?? [];
    const onBank = new Set<ReadLine>();
    for (const c of claimed) {
      if (c.root !== e.root) continue;
      const [debit, credit] = e.turned ? [c.creditMinor, c.debitMinor] : [c.debitMinor, c.creditMinor];
      const hit = mine.find((l) => !onBank.has(l) && l.accountId === c.accountId && l.debitMinor === debit && l.creditMinor === credit);
      if (hit !== undefined) onBank.add(hit);
    }
    const parts: PayoutPart[] = onBank.size === 0 ? [] : [{ event: null, role: 'bank', lines: mine.filter((l) => onBank.has(l)).map(partLine), unsure: false }];
    const layout = readLayout(own, mine, e.turned ? -1 : 1, onBank, vatAccountOf, clearingOf(first.system, first.processor, e.root));
    if (typeof layout === 'string') parts.push({ event: null, role: 'whole', lines: mine.filter((l) => !onBank.has(l)).map(partLine), unsure: false });
    else {
      own.forEach((x, i) => {
        const part = layout[i] as { lines: ReadLine[]; unsure: boolean };
        parts.push({ event: { id: x.id, kind: (x.stated as StatedFigures).kind, refsJson: x.refs, counterparty: x.payer }, role: 'event', lines: part.lines.map(partLine), unsure: part.unsure });
      });
    }
    return { id: e.id, date: e.date, source: e.source, reverses: e.reverses, system: first.system, processor: first.processor, parts, unread: typeof layout === 'string' ? layout : null };
  });
}

/** A line as it is read here: with the VAT amount it states, which pairs it with its VAT line. */
type ReadLine = PartLine & { taxMinor: number };

const partLine = ({ taxMinor: _tax, ...line }: ReadLine): PartLine => line;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The VAT account a tax code's VAT is booked on (`linesFor`): 2200 for a sale, 1171 for an investment (form line 405), else 1170. */
function vatAccountsByCode(ctx: WorkspaceContext): (code: string | null) => string | null {
  let byCode: Map<string, string> | null = null;
  return (code) => {
    if (code === null) return null;
    byCode ??= new Map(
      (ctx.store.db.prepare('SELECT code, kind, esa_form_line AS formLine FROM tax_code WHERE workspace_id = ?').all(ctx.workspaceId) as { code: string; kind: string; formLine: string | null }[]).map((t) => [
        t.code,
        t.kind === 'output' ? '2200' : t.formLine === '405' ? '1171' : '1170',
      ]),
    );
    return byCode.get(code) ?? null;
  };
}

/**
 * The clearing account a payout entry was booked on, where the book keeps it (`clearingAccountsNoted`); else every account the source
 * has or had (`clearingDays.ts`), also one in the middle of a list of days, which its template never named.
 */
function clearingAccountsOf(ctx: WorkspaceContext, roots: readonly string[]): (system: string, processor: string, root: string) => ReadonlySet<string> {
  const bySource = new Map<string, ReadonlySet<string>>();
  const notedOf = clearingAccountsNoted(ctx, roots);
  return (system, processor, root) => {
    const noted = notedOf({ system, processor }, root);
    if (noted !== null) return new Set([noted]);
    const key = JSON.stringify([system, processor]);
    let ids = bySource.get(key);
    if (ids === undefined) {
      const list = clearingListOf(ctx, system, processor);
      ids = new Set([...(list === null ? [] : clearingAccountsEver(list)), ...accountsEverNamed(ctx, { system, processor })]);
      bySource.set(key, ids);
    }
    return ids;
  };
}

const VAT_ACCOUNTS = new Set(['2200', '1170', '1171']);

/** The lines one event may have booked: one line and, when it states VAT, its VAT line. */
interface Unit {
  lines: ReadLine[];
  /** What the lines add up to, and what the first and the VAT line carry, credit less debit, turned for a reversal. */
  total: number;
  net: number;
  vat: number;
  /** Everything a figure reads of the lines: two units with one mark are the same to every reader. */
  mark: string;
  /** In the fixed order of stored fields: account number, tax code, amounts, VAT account. */
  order: string;
  /** True when its VAT line could have been another one, on another account. */
  unsure: boolean;
}

/**
 * Each event's lines, in the order of `events`, or why the entry is not read. `sign` is -1 for a reversal, whose lines
 * carry the sides turned. `onBank` are the lines a bank line claimed: they are nobody's. `clearing` are the clearing
 * accounts the source's template names or ever named.
 */
function readLayout(
  events: readonly BookedEvent[],
  lines: readonly ReadLine[],
  sign: 1 | -1,
  onBank: ReadonlySet<ReadLine>,
  vatAccountOf: (code: string | null) => string | null,
  clearing: ReadonlySet<string>,
): { lines: ReadLine[]; unsure: boolean }[] | PayoutUnread {
  if (events.some((x) => x.stated === null)) return 'event_unknown';
  const amount = (l: ReadLine): number => sign * (l.creditMinor - l.debitMinor);
  const pad = (n: number): string => String(n + 2 ** 52).padStart(17, '0');
  const fields = (l: ReadLine): string => [l.number, l.accountId, l.taxCode ?? '', pad(amount(l)), pad(l.taxMinor)].join('|');
  const free = lines.filter((l) => !onBank.has(l)).sort((a, b) => cmp(fields(a), fields(b)));

  // 1. Every line that states VAT takes the VAT line of its amount, on the account its tax code books VAT on.
  const taken = new Set<ReadLine>();
  const units: Unit[] = [];
  const unitOf = (first: ReadLine, vatLine: ReadLine | null, unsure: boolean): Unit => {
    const both = vatLine === null ? [first] : [first, vatLine];
    const mark = JSON.stringify(both.map((l) => [l.accountId, l.debitMinor, l.creditMinor, l.taxCode, l.taxMinor]));
    return { lines: both, total: both.reduce((s, l) => s + amount(l), 0), net: amount(first), vat: vatLine === null ? 0 : amount(vatLine), mark, order: both.map(fields).join('||'), unsure };
  };
  for (const first of free) {
    if (!first.statesVat) continue;
    const wanted = Math.sign(amount(first)) * first.taxMinor;
    const open = free.filter((l) => !l.statesVat && !taken.has(l) && VAT_ACCOUNTS.has(l.number) && amount(l) === wanted);
    if (open.length === 0) return 'lines_not_the_plans';
    const expected = vatAccountOf(first.taxCode);
    const vatLine = open.find((l) => l.number === expected) ?? (open[0] as ReadLine);
    taken.add(first).add(vatLine);
    units.push(unitOf(first, vatLine, vatLine.number !== expected && open.some((l) => l.accountId !== vatLine.accountId)));
  }
  for (const l of free) if (!taken.has(l)) units.push(unitOf(l, null, false));
  units.sort((a, b) => cmp(a.order, b.order));

  // 2. One line may stay over, and it is told before the events take theirs: it balances the entry, so it is the
  //    line of what all events add up to, on the other side, and it stands on the source's clearing account. Without
  //    this an event that states that very amount without VAT (a refund of half a sale) could take it for its own.
  const over = units.length - events.length;
  if (over < 0 || over > 1) return 'lines_not_the_plans';
  // What the events and the bank's line leave open: an earlier period's members come through the clearing account too.
  const spareTotal = 0 - events.reduce((sum, x) => sum + (x.stated as StatedFigures).amountMinor, 0) - lines.filter((l) => onBank.has(l)).reduce((sum, l) => sum + amount(l), 0);
  let spareUnsure = false;
  if (over === 1) {
    const rest = spareTotal;
    const fitting = units.filter((u) => u.lines.length === 1 && u.total === rest);
    const spare = fitting.find((u) => clearing.has((u.lines[0] as ReadLine).accountId)) ?? fitting[0];
    if (spare === undefined) return 'lines_not_the_plans';
    // On no clearing account the source ever had (nothing in TILL books that): then which line it is, is not recorded.
    spareUnsure = !clearing.has((spare.lines[0] as ReadLine).accountId) && fitting.some((u) => u.mark !== spare.mark);
    units.splice(units.indexOf(spare), 1);
  }

  // 3. Each event takes a unit of its total: first one whose net and VAT are the ones it stated, else any of that total.
  //    Where the units it could take differ in what a figure reads, the part says so.
  const byTotal = new Map<number, { events: number[]; units: Unit[] }>();
  const groupOf = (total: number): { events: number[]; units: Unit[] } => {
    const g = byTotal.get(total) ?? { events: [], units: [] };
    byTotal.set(total, g);
    return g;
  };
  events.forEach((x, i) => groupOf((x.stated as StatedFigures).amountMinor).events.push(i));
  for (const u of units) groupOf(u.total).units.push(u);
  const out = new Map<number, { lines: ReadLine[]; unsure: boolean }>();
  for (const [total, g] of byTotal) {
    if (g.units.length !== g.events.length) return 'lines_not_the_plans';
    const beside = spareUnsure && total === spareTotal;
    const left = [...g.units];
    const give = (i: number, among: readonly Unit[], u: Unit): void => {
      out.set(i, { lines: u.lines, unsure: beside || u.unsure || among.some((v) => v.mark !== u.mark) });
      left.splice(left.indexOf(u), 1);
    };
    const statedOf = (i: number): string => {
      const s = (events[i] as BookedEvent).stated as StatedFigures;
      return `${s.netMinor}|${s.vatMinor ?? 0}`;
    };
    const later: number[] = [];
    for (const key of new Set(g.events.map(statedOf))) {
      const fitting = left.filter((u) => `${u.net}|${u.vat}` === key);
      g.events
        .filter((i) => statedOf(i) === key)
        .forEach((i, n) => {
          const u = fitting[n];
          if (u === undefined) later.push(i);
          else give(i, fitting, u);
        });
    }
    // The rest by the total alone (a purchase whose VAT is cost, a payment of another source).
    const among = [...left];
    for (const i of later) give(i, among, left[0] as Unit);
  }
  return events.map((_x, i) => out.get(i) as { lines: ReadLine[]; unsure: boolean });
}
