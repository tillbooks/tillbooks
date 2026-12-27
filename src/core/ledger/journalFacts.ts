/**
 * THE FACTS A JOURNAL ROW CARRIES beside its header (A02 §4c, Journal of 22.12.2026): its account per side, its kind,
 * the record it came from, whom it was with, its receipts, its notes and its reversal link. `list_journal` puts them on
 * the rows of whoever asks (`facts`, a page, or any search, filter, order or fold), `journal_summary` counts and folds by them, so a page and an agent never open an entry to learn them.
 *
 * All DERIVED at read time, none stored. Each loader reads one list of entry ids in one statement, and every table it
 * joins is bound to the workspace (§H-TENANT).
 *
 * WHO READS WHAT. A row reaches into another record's table only when the caller may read THAT record (`read_sales` for
 * documents, payments and bank lines, `read_books` for supplier bills), the fence `search_global` uses. And an entry
 * whose text is withheld (`settlement/entryText.ts`: a settlement booking names its payer) carries no partner either.
 */
import { noteWithdrawnSql } from '../review/notes.js';
import type { WorkspaceContext } from '../context.js';
import { STATEMENT_IS_VOUCHER_SQL } from '../accounts/accounts.js';
import { receiptFilesOf, receiptWithoutFile } from '../files/entryReceipts.js';
import { getSetting } from '../settings/settings.js';
import { entryTextHidden } from '../settlement/entryText.js';
import { resolveContactRef } from '../sales/contact.js';
import { compareTie } from './tieOrder.js';

/** One side of an entry in the list: its main account, and how many further ones stand on that side. */
export type JournalSideAccount = {
  readonly accountId: string;
  readonly number: string;
  readonly name: string;
  readonly more: number;
};

/** The other half of a reversal pair. */
export type JournalPairLink = { readonly entryId: string; readonly number: string | null; readonly date: string };

/** The record an entry was booked from, as a place in the Studio. `label` is that record's own number or day. */
export type JournalSourceLink = {
  readonly kind: string;
  readonly id: string;
  readonly label: string | null;
  readonly route: string;
};

/**
 * `attached`: files hang on the entry or on its source record. `source`: no file, and the source is the company's own
 * document (an invoice is its own voucher). `missing`: a receipt is expected and none is there. `none`: none expected.
 */
export type JournalReceiptState = 'attached' | 'source' | 'missing' | 'none';
export type JournalReceipt = { readonly state: JournalReceiptState; readonly count: number };

export type JournalFacts = {
  readonly debitAccount: JournalSideAccount | null;
  readonly creditAccount: JournalSideAccount | null;
  /** What kind of booking it is: its `source`, told apart where one source books several kinds (`kindOf`). */
  readonly kind: string;
  readonly sourceLink: JournalSourceLink | null;
  readonly partner: string | null;
  readonly receipt: JournalReceipt;
  readonly noteCount: number;
  /** The standing reversal of this entry, or null. A reversal that was itself reversed no longer stands. */
  readonly reversedBy: JournalPairLink | null;
  /** The entry this one reverses, or null. */
  readonly reverses: JournalPairLink | null;
};

/** The header columns the facts are read against. */
export interface FactsRow {
  readonly id: string;
  readonly source: string;
  readonly status: string;
  readonly reversesEntryId: string | null;
}

/** One leg as the filters read it. */
export interface JournalLeg {
  accountId: string;
  number: string;
  name: string;
  type: string;
  debit: number;
  credit: number;
  baseDebit: number;
  baseCredit: number;
  /** The account's voucher is the bank statement (`STATEMENT_IS_VOUCHER_SQL`). */
  statementIsVoucher: boolean;
}

/** The accounts a derived MWST leg stands on (A06 §3): beside another leg on its side, such a leg is not the side's account. */
export const VAT_LEG_NUMBERS: ReadonlySet<string> = new Set(['1170', '1171', '2200']);

const IDS = '(SELECT value FROM json_each(@ids))';

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const held = map.get(key);
  if (held === undefined) map.set(key, [value]);
  else held.push(value);
}

/** Every leg of the entries, in booking order. */
export function legsOf(ctx: WorkspaceContext, ids: readonly string[]): Map<string, JournalLeg[]> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.entry_id, l.account_id, a.number, a.name, a.type, l.debit_minor, l.credit_minor, l.base_debit_minor, l.base_credit_minor,
              ${STATEMENT_IS_VOUCHER_SQL('a')} AS voucher
         FROM json_each(@ids) i
        CROSS JOIN journal_line l ON l.entry_id = i.value
        CROSS JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = @ws
        CROSS JOIN account a ON a.id = l.account_id AND a.workspace_id = @ws
        ORDER BY l.rowid`,
    )
    .all({ ws: ctx.workspaceId, ids: JSON.stringify(ids) }) as {
    entry_id: string;
    account_id: string;
    number: string;
    name: string;
    type: string;
    debit_minor: number;
    credit_minor: number;
    base_debit_minor: number;
    base_credit_minor: number;
    voucher: number;
  }[];
  const out = new Map<string, JournalLeg[]>();
  for (const r of rows) {
    push(out, r.entry_id, {
      accountId: r.account_id,
      number: r.number,
      name: r.name,
      type: r.type,
      debit: r.debit_minor,
      credit: r.credit_minor,
      baseDebit: r.base_debit_minor,
      baseCredit: r.base_credit_minor,
      statementIsVoucher: r.voucher === 1,
    });
  }
  return out;
}

/** The legs on one side. A leg of nothing stands on neither. */
export function legsOn(legs: readonly JournalLeg[], side: 'debit' | 'credit'): JournalLeg[] {
  return legs.filter((l) => (side === 'debit' ? l.debit > 0 || l.baseDebit > 0 : l.credit > 0 || l.baseCredit > 0));
}

/**
 * The side's account in the list: the one that carries most of it (at equal amounts the lowest account number,
 * `tieOrder.ts`, as `sidesOfEntries` picks it), and how many
 * FURTHER accounts stand there. A MWST leg beside another leg is that leg's tax, not a further account.
 */
export function sideOf(legs: readonly JournalLeg[], side: 'debit' | 'credit'): JournalSideAccount | null {
  const all = legsOn(legs, side);
  const own = all.filter((l) => !VAT_LEG_NUMBERS.has(l.number));
  const sums = new Map<string, { leg: JournalLeg; sum: number }>();
  for (const l of own.length > 0 ? own : all) {
    const amount = side === 'debit' ? l.baseDebit : l.baseCredit;
    const held = sums.get(l.accountId);
    if (held === undefined) sums.set(l.accountId, { leg: l, sum: amount });
    else held.sum += amount;
  }
  let main: { leg: JournalLeg; sum: number } | undefined;
  for (const s of sums.values()) if (main === undefined || s.sum > main.sum || (s.sum === main.sum && compareTie(s.leg, main.leg) < 0)) main = s;
  return main === undefined ? null : { accountId: main.leg.accountId, number: main.leg.number, name: main.leg.name, more: sums.size - 1 };
}

// --- the record an entry was booked from ---------------------------------------------------------------------

interface LinkRow {
  entry_id: string;
  id: string;
  label: string | null;
  partner: string | null;
  /** The contact the record froze. Its name is read through `resolveContactRef`: after a merge, the survivor's. */
  contact_id: string | null;
  /** The kind of booking this record makes of the entry, where the entry's `source` alone does not say it. */
  kind: string | null;
}
interface LinkReader {
  kind: string;
  /** The read right the record's own verbs ask for: without it the row names no source. */
  capability: 'read_sales' | 'read_books' | 'hr.read' | 'hr.payroll' | 'cash.read';
  /** Selects `entry_id, id, label, partner, contact_id, kind` for the entry ids, tenant-bound. */
  sql: string;
  route: (id: string, label: string | null) => string;
}

const enc = encodeURIComponent;
const plain = (table: string, entry: string, label = 'NULL', kind = 'NULL'): string =>
  `SELECT t.${entry} AS entry_id, t.id AS id, ${label} AS label, NULL AS partner, NULL AS contact_id, ${kind} AS kind
     FROM ${table} t WHERE t.workspace_id = @ws AND t.${entry} IN ${IDS}`;

/** In order of precedence: the first reader that knows an entry names its source. */
const LINK_READERS: readonly LinkReader[] = [
  {
    kind: 'document',
    capability: 'read_sales',
    sql: `SELECT t.posted_entry_id AS entry_id, t.id AS id, t.number AS label, NULL AS partner, t.contact_id AS contact_id, NULL AS kind
            FROM document t
           WHERE t.workspace_id = @ws AND t.posted_entry_id IN ${IDS}`,
    route: (id) => `/documents/${enc(id)}`,
  },
  {
    kind: 'vendor_bill',
    capability: 'read_books',
    sql: `SELECT t.entry_id AS entry_id, t.id AS id, t.vendor_reference AS label, NULL AS partner, t.contact_id AS contact_id, NULL AS kind
            FROM vendor_bill t
           WHERE t.workspace_id = @ws AND t.entry_id IN ${IDS}`,
    route: (id) => `/bills?bill=${enc(id)}`,
  },
  {
    kind: 'vendor_credit',
    capability: 'read_books',
    sql: `SELECT t.entry_id AS entry_id, t.id AS id, t.vendor_reference AS label, NULL AS partner, t.contact_id AS contact_id, NULL AS kind
            FROM vendor_credit t
           WHERE t.workspace_id = @ws AND t.entry_id IN ${IDS}`,
    route: () => '/bills?tab=credits',
  },
  {
    kind: 'vendor_credit',
    capability: 'read_books',
    sql: `SELECT t.entry_id AS entry_id, c.id AS id, c.vendor_reference AS label, NULL AS partner, c.contact_id AS contact_id, NULL AS kind
            FROM vendor_credit_application t
            JOIN vendor_credit c ON c.id = t.credit_id AND c.workspace_id = t.workspace_id
           WHERE t.workspace_id = @ws AND t.entry_id IN ${IDS}`,
    route: () => '/bills?tab=credits',
  },
  {
    kind: 'vendor_bill',
    capability: 'read_books',
    sql: `SELECT t.entry_id AS entry_id, b.id AS id, b.vendor_reference AS label, NULL AS partner, b.contact_id AS contact_id, NULL AS kind
            FROM vendor_bill_correction t
            JOIN vendor_bill b ON b.id = t.vendor_bill_id AND b.workspace_id = t.workspace_id
           WHERE t.workspace_id = @ws AND t.entry_id IN ${IDS}`,
    route: (id) => `/bills?bill=${enc(id)}`,
  },
  // The event's own words and its counterparty stay where they are: they name who paid.
  { kind: 'settlement', capability: 'read_books', sql: plain('settlement_event', 'entry_id', 'NULL', "'settlement'"), route: () => '/umsatz' },
  { kind: 'payroll', capability: 'read_books', sql: plain('wage_journal_posts', 'posted_entry_id', 'NULL', "'wage'"), route: () => '/personal' },
  { kind: 'payroll', capability: 'read_books', sql: plain('payroll_settlements', 'posted_entry_id', 'NULL', "'wage'"), route: () => '/personal' },
  { kind: 'payroll', capability: 'hr.payroll', sql: plain('payroll_net_pay_runs', 'entry_id', 'NULL', "'wage'"), route: () => '/personal' },
  { kind: 'payroll', capability: 'hr.payroll', sql: plain('payroll_net_claim_runs', 'entry_id', 'NULL', "'wage'"), route: () => '/personal' },
  { kind: 'payroll', capability: 'hr.payroll', sql: plain('payroll_advances', 'entry_id', 'NULL', "'wage'"), route: () => '/personal' },
  {
    kind: 'bank_line',
    capability: 'read_sales',
    sql: `SELECT COALESCE(d.entry_id, p.journal_entry_id) AS entry_id, b.id AS id, COALESCE(b.booking_date, b.value_date) AS label,
                 COALESCE(x.counterparty_name, b.payer_name) AS partner,
                 COALESCE(p.counterparty_id, d.contact_id) AS contact_id, NULL AS kind
            FROM bank_line_decision d
            JOIN bank_txn b ON b.id = d.bank_txn_id AND b.workspace_id = d.workspace_id
            LEFT JOIN bank_txn_detail x ON x.bank_txn_id = b.id AND x.workspace_id = b.workspace_id
            LEFT JOIN payment p ON p.id = d.payment_id AND p.workspace_id = d.workspace_id
           WHERE d.workspace_id = @ws AND d.superseded_at IS NULL AND COALESCE(d.entry_id, p.journal_entry_id) IN ${IDS}`,
    route: (id) => `/bank?tab=booked&line=${enc(id)}`,
  },
  {
    kind: 'payment',
    capability: 'read_sales',
    sql: `SELECT t.journal_entry_id AS entry_id, t.id AS id, NULL AS label, NULL AS partner, t.counterparty_id AS contact_id, NULL AS kind
            FROM payment t
           WHERE t.workspace_id = @ws AND t.journal_entry_id IN ${IDS}`,
    route: (id) => `/payments?payment=${enc(id)}`,
  },
  { kind: 'expense_claim', capability: 'hr.read', sql: plain('expense_claim', 'posted_entry_id'), route: () => '/personal' },
  {
    kind: 'asset',
    capability: 'read_books',
    sql: `SELECT t.journal_entry_id AS entry_id, t.asset_id AS id, NULL AS label, NULL AS partner, NULL AS contact_id, NULL AS kind
            FROM asset_transaction t WHERE t.workspace_id = @ws AND t.journal_entry_id IN ${IDS}`,
    route: (id) => `/assets?asset=${enc(id)}`,
  },
  { kind: 'depreciation_run', capability: 'read_books', sql: plain('asset_depreciation_run', 'journal_entry_id'), route: () => '/depreciation-runs' },
  { kind: 'cash', capability: 'cash.read', sql: plain('cash_book_entry', 'entry_id', 'NULL', "'cash'"), route: () => '/kasse' },
  { kind: 'cash', capability: 'cash.read', sql: plain('cash_takings', 'entry_id', 'NULL', "'cash'"), route: () => '/kasse' },
  { kind: 'cash', capability: 'cash.read', sql: plain('pos_sale', 'entry_id'), route: () => '/kasse' },
  { kind: 'vat_settlement', capability: 'read_books', sql: plain('vat_settlement', 'entry_id', 't.period_label'), route: (_id, label) => (label === null ? '/mwst' : `/mwst?period=${enc(label)}`) },
  { kind: 'dunning_run', capability: 'read_sales', sql: plain('dunning_run', 'fee_entry_id'), route: () => '/dunning' },
  { kind: 'fx_revaluation', capability: 'read_books', sql: plain('fx_revaluation', 'entry_id', 't.period_end'), route: () => '/fx' },
  { kind: 'fx_revaluation', capability: 'read_books', sql: plain('fx_revaluation', 'residual_entry_id', 't.period_end'), route: () => '/fx' },
];

interface EntryLinks {
  link: JournalSourceLink | null;
  partner: string | null;
  kind: string | null;
  /** The company's own sales document posted it: said to whoever reads the booking, the document itself only by right. */
  issued: boolean;
}

function linksOf(ctx: WorkspaceContext, ids: readonly string[], hidden: (entryId: string) => boolean): Map<string, EntryLinks> {
  const bound = { ws: ctx.workspaceId, ids: JSON.stringify(ids) };
  const may = new Map<string, boolean>();
  const mayRead = (cap: LinkReader['capability']): boolean => {
    let answer = may.get(cap);
    if (answer === undefined) {
      answer = ctx.capabilities.assert(cap).ok;
      may.set(cap, answer);
    }
    return answer;
  };
  const names = new Map<string, string | null>();
  const nameOf = (contactId: string): string | null => {
    let name = names.get(contactId);
    if (name === undefined) {
      name = resolveContactRef(ctx, contactId)?.name ?? null;
      names.set(contactId, name);
    }
    return name;
  };
  const said = new Map<string, string>();
  const out = new Map<string, EntryLinks>();
  for (const reader of LINK_READERS) {
    const readable = mayRead(reader.capability);
    for (const row of ctx.store.db.prepare(reader.sql).all(bound) as LinkRow[]) {
      let held = out.get(row.entry_id);
      if (held === undefined) {
        held = { link: null, partner: null, kind: null, issued: false };
        out.set(row.entry_id, held);
      }
      // The category alone is said before the right is asked: that it is a wage or a cash booking, never whose or what record.
      held.kind ??= row.kind;
      held.issued ||= reader.kind === 'document';
      if (!readable) continue;
      held.link ??= { kind: reader.kind, id: row.id, label: row.label, route: reader.route(row.id, row.label) };
      if (hidden(row.entry_id)) continue;
      const contact = row.contact_id === null ? '' : (nameOf(row.contact_id)?.trim() ?? '');
      if (contact !== '') held.partner ??= contact;
      const words = row.partner?.trim() ?? '';
      if (words !== '' && !said.has(row.entry_id)) said.set(row.entry_id, words);
    }
  }
  // A contact any of the records names comes first, whatever its place in the list; the bank's own words stand in for none.
  for (const [entryId, words] of said) {
    const held = out.get(entryId);
    if (held !== undefined) held.partner ??= words;
  }
  return out;
}

/** Whom each of these entries was with, as the journal says it: only from records the caller may read, never a withheld payer. */
export function entryPartners(ctx: WorkspaceContext, ids: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  for (const [entryId, l] of linksOf(ctx, ids, entryTextHidden(ctx))) if (l.partner !== null) out.set(entryId, l.partner);
  return out;
}

/** Which way the payments among these entries went. */
function paymentDirections(ctx: WorkspaceContext, ids: readonly string[]): Map<string, string> {
  const rows = ctx.store.db
    .prepare(`SELECT journal_entry_id AS entry_id, direction FROM payment WHERE workspace_id = @ws AND journal_entry_id IN ${IDS}`)
    .all({ ws: ctx.workspaceId, ids: JSON.stringify(ids) }) as { entry_id: string; direction: string }[];
  return new Map(rows.map((r) => [r.entry_id, r.direction]));
}

/** The kind of booking: a payment by its direction, a booking whose record says more than its source, else the source. */
function kindOf(row: FactsRow, links: EntryLinks | undefined, direction: string | undefined): string {
  if (row.source === 'reversal') return 'reversal';
  if (direction !== undefined) return direction === 'incoming' ? 'payment_in' : 'payment_out';
  return links?.kind ?? row.source;
}

// --- receipts, notes, reversals ------------------------------------------------------------------------------

/** `ledger.receipt_expected`: when a booking without a receipt is marked. */
export type ReceiptExpected = 'purchases' | 'all' | 'off';

function receiptExpectedSetting(ctx: WorkspaceContext): ReceiptExpected {
  return getSetting<ReceiptExpected>(ctx, 'ledger.receipt_expected');
}

/**
 * Kinds that never ask for a receipt of their own: the counterpart of something already evidenced (a payment of a
 * bill), and what the engine computes itself (closing, depreciation, valuation, accruals, wages). A reversal and what
 * it takes back ask for nothing either, by `ledger.receipt_without_file`.
 */
const NO_RECEIPT_KINDS: ReadonlySet<string> = new Set([
  'close', 'fx', 'payment_in', 'payment_out', 'payment', 'dunning', 'asset_depreciation', 'asset_disposal', 'asset_private_share',
  'inventory_valuation', 'accrual', 'provision', 'vat_settlement', 'stock', 'landed_cost', 'wage', 'settlement', 'pos',
]);

/**
 * Is a receipt expected for this booking? Under `purchases` for one that puts something on an expense account whose
 * voucher is not the bank statement (`statement_is_voucher`, the inbox's own predicate per account), under `all` for
 * every booking that is not a counterpart or computed.
 */
function expects(rule: ReceiptExpected, kind: string, legs: readonly JournalLeg[]): boolean {
  if (rule === 'off' || NO_RECEIPT_KINDS.has(kind)) return false;
  if (rule === 'all') return true;
  return legsOn(legs, 'debit').some((l) => l.type === 'expense' && !l.statementIsVoucher);
}

/** The notes somebody left and did not take back. What TILL's own period preparation wrote is a label for the review and not counted. */
function noteCounts(ctx: WorkspaceContext, ids: readonly string[]): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.entry_id, COUNT(*) AS n FROM entry_review r
        WHERE r.workspace_id = @ws AND r.comment IS NOT NULL AND r.comment <> '' AND r.source <> 'prepare' AND NOT (${noteWithdrawnSql('r')})
          AND r.entry_id IN ${IDS}
        GROUP BY r.entry_id`,
    )
    .all({ ws: ctx.workspaceId, ids: JSON.stringify(ids) }) as { entry_id: string; n: number }[];
  return new Map(rows.map((r) => [r.entry_id, r.n]));
}

interface Reversals {
  reversedBy: (entryId: string) => JournalPairLink | null;
  reverses: (entryId: string) => JournalPairLink | null;
}

/**
 * The reversal pairs of the WHOLE book, never of a period: a December reversal of a November booking must mark the
 * booking in November too. A reversal can itself be reversed, and then the first entry stands again, so "reversed" asks
 * whether some reversal of it still stands, up the chain.
 */
function reversalsOf(ctx: WorkspaceContext): Reversals {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.id, r.date, rn.display AS number, o.id AS origin_id, o.date AS origin_date, n.display AS origin_number
         FROM journal_entry r
         JOIN journal_entry o ON o.id = r.reverses_entry_id AND o.workspace_id = r.workspace_id
         LEFT JOIN journal_entry_number rn ON rn.entry_id = r.id AND rn.workspace_id = r.workspace_id
         LEFT JOIN journal_entry_number n ON n.entry_id = o.id AND n.workspace_id = o.workspace_id
        WHERE r.workspace_id = ? AND r.status = 'posted'
        ORDER BY r.created_at, r.rowid`,
    )
    .all(ctx.workspaceId) as { id: string; date: string; number: string | null; origin_id: string; origin_date: string; origin_number: string | null }[];
  const of = new Map<string, (typeof rows)[number][]>();
  const origin = new Map<string, JournalPairLink>();
  for (const r of rows) {
    push(of, r.origin_id, r);
    origin.set(r.id, { entryId: r.origin_id, number: r.origin_number, date: r.origin_date });
  }
  const standing = (entryId: string): (typeof rows)[number] | undefined => (of.get(entryId) ?? []).filter((r) => standing(r.id) === undefined).at(-1);
  return {
    reversedBy: (entryId) => {
      const r = standing(entryId);
      return r === undefined ? null : { entryId: r.id, number: r.number, date: r.date };
    },
    reverses: (entryId) => origin.get(entryId) ?? null,
  };
}

/** The facts of these entries, and their legs (the filters read the legs, the row does not carry them). */
export function journalFacts(
  ctx: WorkspaceContext,
  rows: readonly FactsRow[],
  hidden: (entryId: string) => boolean,
): Map<string, { facts: JournalFacts; legs: readonly JournalLeg[] }> {
  if (rows.length === 0) return new Map();
  const ids = rows.map((r) => r.id);
  const legs = legsOf(ctx, ids);
  const links = linksOf(ctx, ids, hidden);
  const directions = paymentDirections(ctx, ids);
  const notes = noteCounts(ctx, ids);
  const reversals = reversalsOf(ctx);
  const files = receiptFilesOf(ctx, ids);
  const rule = receiptExpectedSetting(ctx);
  const without = receiptWithoutFile(ctx);
  return new Map(
    rows.map((row) => {
      const own = legs.get(row.id) ?? [];
      const linked = links.get(row.id);
      const kind = kindOf(row, linked, directions.get(row.id));
      const reversedBy = reversals.reversedBy(row.id);
      const count = files.get(row.id)?.length ?? 0;
      const issued = without.ownDocuments && linked?.issued === true;
      const settled = without.reversals && (reversedBy !== null || kind === 'reversal');
      const state: JournalReceiptState = count > 0 ? 'attached' : issued ? 'source' : !settled && expects(rule, kind, own) ? 'missing' : 'none';
      const facts: JournalFacts = {
        debitAccount: sideOf(own, 'debit'),
        creditAccount: sideOf(own, 'credit'),
        kind,
        sourceLink: linked?.link ?? null,
        partner: linked?.partner ?? null,
        receipt: { state, count },
        noteCount: notes.get(row.id) ?? 0,
        reversedBy,
        reverses: reversals.reverses(row.id),
      };
      return [row.id, { facts, legs: own }];
    }),
  );
}
