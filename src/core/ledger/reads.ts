/**
 * A02 read models (Pattern P5): `getEntry` and `listJournal`. Pure computed reads, no write twin.
 * This is the one place journal rows cross the persistence boundary, so it is where snake_case DB
 * columns become the camelCase interface.
 */

import { draftVersionOf } from './draftVersion.js';
import { noteWithdrawnSql } from '../review/notes.js';
import type { WorkspaceContext } from '../context.js';
import { entryTextHidden } from '../settlement/entryText.js';
import { projectsOfEntry } from './projectLine.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, optionalText } from './inputGuards.js';
import { statesConversionBasis } from './postEntry.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { applySavedView } from '../customization/views.js';
import { plainIntegerOf } from './entryNumber.js';
import { resolveAccountReference } from './openingBalances.js';
import { reversalOwnerOf } from './reverseEntry.js';
import type { ReversalOwner } from './reverseEntry.js';
import { receiptPlacesOf } from '../files/entryReceipts.js';
import { VAT_LEG_NUMBERS, journalFacts } from './journalFacts.js';
import type { JournalFacts, JournalSideAccount } from './journalFacts.js';
import { foldRows, foldsPrint, pageOf, dayPlaceOf, placeOf, queryRows, readJournalQuery, summarise } from './journalQuery.js';
import type { JournalColumn, JournalItem, JournalQueryInput, JournalRowRead, JournalSummaryRead } from './journalQuery.js';
import { compareTie } from './tieOrder.js';

interface EntryRow {
  id: string;
  workspace_id: string;
  date: string;
  ref: string | null;
  description: string | null;
  status: string;
  reverses_entry_id: string | null;
  reversed_day: string | null;
  idempotency_key: string | null;
  source: string;
  created_by: string | null;
  created_at: string;
  /** The Belegnummer's display (A02 §4b), joined from `journal_entry_number`; null on a draft. */
  entry_number: string | null;
}

interface LineRow {
  id: string;
  entry_id: string;
  account_id: string;
  cost_center_id: string | null;
  debit_minor: number;
  credit_minor: number;
  currency: string;
  base_debit_minor: number;
  base_credit_minor: number;
  fx_rate: string | null;
  tax_code: string | null;
  tax_base_minor: number | null;
  tax_amount_minor: number | null;
  supply_date: string | null;
  ic_partner_company?: string | null;
}

/**
 * The entry HEADER as every read model publishes it: the one place snake_case becomes camelCase.
 *
 * Named rather than inferred because `GetEntryOk` and `ListJournalOk` below are what the Studio and
 * the MCP layer read, and a payload built out of anonymous inferred shapes is a payload nobody can
 * name in a signature. The declaration is what makes a renamed column a compile error at the reader
 * instead of an `undefined` on screen.
 */
export type JournalEntryView = {
  readonly id: string;
  readonly workspaceId: string;
  readonly date: string;
  readonly ref: string | null;
  readonly description: string | null;
  /** Present (true) only when the entry HAS a text this reader may not see (`settlement/entryText.ts`). */
  readonly descriptionHidden?: true;
  readonly status: string;
  readonly reversesEntryId: string | null;
  /** A07 §3.1b: the day a reversal undoes, only across a change of the VAT rates; its undated lines report on it. */
  readonly reversedDay?: string;
  readonly idempotencyKey: string | null;
  readonly source: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
  /**
   * The Belegnummer (D178 point 2, A02 §4b) as a person reads it (`118`, `2026-0007`, `B17`), or null for
   * a draft and for an entry posted while numbering was off and not yet caught up. Read from the
   * append-only `journal_entry_number` row, never derived here.
   */
  readonly number: string | null;
};

/** One journal line as `get_entry` publishes it, with BOTH money pairs denominated (see `mapLine`). */
export type JournalLineView = {
  readonly id: string;
  readonly entryId: string;
  readonly account: string;
  readonly costCenter: string | null;
  readonly debit: number;
  readonly credit: number;
  readonly currency: string;
  readonly baseDebit: number;
  readonly baseCredit: number;
  readonly baseCurrency: string;
  readonly fxRate: string | null;
  readonly taxCode: string | null;
  readonly taxBase: number | null;
  readonly taxAmount: number | null;
  /**
   * The Leistungsdatum the line's VAT was priced at (F2), or null when it is the entry date. A reader
   * that composes the line again (the Studio reopening a draft, C10) needs it to re-price at the SAME
   * supply-date rate the trace froze, rather than at the entry date's.
   */
  readonly supplyDate: string | null;
  /** A46 K2 (US-A46.85): the partner company of a Konzernkonto line; absent on every other line. */
  readonly partner?: string;
  /**
   * D285 KR1 (US-A01.K28): the project of the line through THE reader `projectOfLine` (the column, else the
   * insert-only link of a line posted before the column existed); absent on a line with none.
   */
  readonly project?: string;
};

/**
 * One row of the journal list: the header, its computed total, the facts a reader would otherwise open the entry
 * for (`journalFacts.ts`), and the §H-FX group when the entry states a conversion basis.
 *
 * The three FX fields are OPTIONAL rather than nullable, which is the same distinction `PostEntryOk`
 * draws and for the same reason: "absent" is what a caller actually observes on a base-currency
 * entry, and `mapJournalEntry` omits the group rather than nulling it. `baseTotal` and `fxRate` are
 * additionally NULLABLE inside that group, because a foreign entry that has not posted yet has the
 * label and neither figure (the SQL fences both to `status = 'posted'`).
 */
/** One side (Soll or Haben) of an entry in a list: its main account, and how many further accounts stand there. */
export type JournalListAccount = JournalSideAccount;

export type JournalListEntry = JournalListHeader & JournalFacts;

/** The row without the facts: what `list_journal` answers a caller who asks for nothing of A02 §4c. */
export type JournalListHeader = JournalEntryView & {
  readonly total: number;
  readonly currency: string | null;
  readonly baseTotal?: number | null;
  readonly fxRate?: string | null;
  readonly baseCurrency?: string;
};

function mapEntry(row: EntryRow, hidden: (entryId: string) => boolean): JournalEntryView {
  // The text of a settlement booking names its payer: withheld from a seat that may not see payers, and said so.
  const withheld = row.description !== null && hidden(row.id);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    date: row.date,
    ref: row.ref,
    description: withheld ? null : row.description,
    ...(withheld ? { descriptionHidden: true as const } : {}),
    status: row.status,
    reversesEntryId: row.reverses_entry_id,
    ...(row.reversed_day ? { reversedDay: row.reversed_day } : {}),
    idempotencyKey: row.idempotency_key,
    source: row.source,
    createdBy: row.created_by,
    createdAt: row.created_at,
    number: row.entry_number ?? null,
  };
}

/**
 * A journal-list row: the entry header, its computed total, and the §H-FX trace its own lines carry.
 *
 * All four computed columns are DERIVED from `journal_line` at read time and none is persisted
 * beside the header, the same discipline A10's `DOCUMENT_SELECT` follows. A stored copy of a
 * converted total is a second source of truth that can disagree with the ledger, and deriving makes
 * that disagreement unrepresentable rather than merely unlikely.
 */
interface JournalListRow extends EntryRow {
  total_minor: number;
  currency: string | null;
  base_total_minor: number | null;
  fx_rate: string | null;
}

/**
 * A journal-list entry: the header fields, `total`, and what that total is DENOMINATED IN.
 *
 * `total` is the entry's amount in integer minor units, the SUM of its debit legs. For a balanced
 * entry the debit-leg sum equals the credit-leg sum, so summing the debit legs is the entry's
 * magnitude. A header with no lines totals 0.
 *
 * ## Why `currency` is here at all
 *
 * `total` is the TRANSACTION amount, so on a EUR entry it is not Rappen. Sending it as a bare
 * integer left every client with two options and no third: hardcode a currency, which puts a EUR
 * figure on screen under a CHF label, or fire a `get_entry` per row and convert. Both are the client
 * inventing money, and the Studio journal list carried a written KNOWN GAP rather than pick one.
 * The label belongs beside the number, so it is UNCONDITIONAL: a base-currency entry gets it too.
 *
 * `null` when the entry has no lines. A currency is a property of the ROWS, and an empty draft has
 * none; reporting the base currency there would be the engine making exactly the guess the Studio
 * was refusing to make. A denominated zero is a claim about a zero nobody entered.
 *
 * One currency per entry is a FACT, not an average. `writePostedEntry` stamps one `fx.currency` and
 * one rate on every row it writes, from a single per-ENTRY `currency` input (a per-line currency is
 * not part of `LineInput`); promotion deletes and rewrites the whole line set; `saveDraft` writes one
 * literal for all its rows; and nothing else inserts into `journal_line`. So the first row speaks for
 * the entry, and `test/ledger/journal-list-fx.test.mjs` holds that up over every entry it writes.
 *
 * ## Why the FX group is conditional, and on WHAT
 *
 * `baseTotal` / `fxRate` / `baseCurrency` appear only when the entry states a conversion basis. That
 * predicate is A02's `statesConversionBasis`, imported rather than re-derived, because two copies of
 * this rule is precisely how the pegged case desynchronised before (§H-FX,
 * docs/specs/03-fx-foundation.md section 13). It asks about the CURRENCY and nothing else: a foreign
 * entry states its basis even at a rate of exactly 1, and a base-currency entry states none, because
 * `total` already IS what the books hold and restating it under an identical `baseCurrency` would be
 * noise on the overwhelming majority of entries.
 *
 * The one asymmetry worth naming, and it is the same one `mapDocument` carries: the LABEL is known
 * from the entry's rows, while the FIGURES exist only once something has posted. `saveDraft` writes
 * `base_debit_minor` as a literal copy of `debit_minor` with no rate behind it, so the SQL fences
 * both figures to `status = 'posted'`: summing a draft's copy and calling it a base total would
 * report a conversion that never happened. A foreign entry that has not posted therefore reports
 * `baseCurrency` with both figures null, which is a real arm and not a transitional one.
 *
 * `fxRateAsOf` is deliberately absent, as on the document read model: `journal_line` keeps the rate
 * STRING and the base amounts, and no `rate_as_of` column exists on either journal table. Reporting
 * one would mean re-resolving it from the mutable `exchange_rate` store at read time, and a rate
 * imported later would hand back a validity date that never priced this entry.
 *
 * The names follow this file rather than `list_documents`: `total` pairs with `baseTotal` the way
 * `debit` pairs with `baseDebit` in `mapLine` two functions down. `list_documents` says
 * `totalBaseMinor` because its transaction figure is `totalMinor`. Both are internally consistent;
 * neither should be "fixed" into the other without renaming its partner too.
 */
function mapJournalEntry(row: JournalListRow, baseCurrency: string, hidden: (entryId: string) => boolean): JournalListHeader {
  const currency = row.currency;
  return {
    ...mapEntry(row, hidden),
    total: row.total_minor,
    currency,
    ...(currency !== null && statesConversionBasis({ currency, baseCurrency })
      ? {
          baseTotal: row.base_total_minor ?? null,
          fxRate: row.fx_rate ?? null,
          baseCurrency,
        }
      : {}),
  };
}

/**
 * One journal line, with BOTH of its money pairs denominated.
 *
 * `currency` names `debit` / `credit`, the TRANSACTION amounts. `baseCurrency` names `baseDebit` /
 * `baseCredit`, what the BOOKS hold. Sending the second pair without its label is what this
 * function used to do, and it is the same defect class `mapJournalEntry` was written to end: a
 * response carrying a figure whose unit is not in the response leaves a client two options and no
 * third, hardcode a currency or fire a second verb, and both are the client inventing money. The
 * Studio's Journal drawer took the first and printed "USD 1'000.00 at rate 0.86 is CHF 860.00 in
 * the books" on an immutable EUR-base record.
 *
 * UNCONDITIONAL, unlike `mapJournalEntry`'s FX group, and the asymmetry is not an inconsistency.
 * `list_journal` omits `baseTotal` / `fxRate` / `baseCurrency` on a base-currency entry because
 * those three figures are genuinely absent there and restating an identical total under an
 * identical code would be noise on nearly every entry. Here `baseDebit` and `baseCredit` are
 * ALWAYS on the line, posted or draft, foreign or not, so a label for them is always owed;
 * conditioning it would hand a bare integer to a client on exactly the entries it is most likely
 * to render without checking.
 *
 * `baseCurrencyOf` is the only honest source and it is a fact rather than today's setting for
 * anything posted: `needs_empty_ledger` in `updateWorkspace` locks `workspace.base_currency` the
 * moment a line exists, so for a posted entry it is provably the currency the ledger converted
 * into. A DRAFT's `base_debit_minor` is a literal copy of `debit_minor` rather than a conversion,
 * which is why `mapJournalEntry` fences the journal-list FIGURES to `status = 'posted'`; the label
 * needs no such fence, because `saveDraft` writes `baseCurrencyOf(ctx)` as the row currency too, so
 * on a draft the copy and its label are the same money.
 */
function mapLine(row: LineRow, baseCurrency: string, project?: string): JournalLineView {
  return {
    id: row.id,
    entryId: row.entry_id,
    account: row.account_id,
    costCenter: row.cost_center_id,
    debit: row.debit_minor,
    credit: row.credit_minor,
    currency: row.currency,
    baseDebit: row.base_debit_minor,
    baseCredit: row.base_credit_minor,
    baseCurrency,
    fxRate: row.fx_rate,
    taxCode: row.tax_code,
    taxBase: row.tax_base_minor,
    taxAmount: row.tax_amount_minor,
    supplyDate: row.supply_date ?? null,
    ...(typeof row.ic_partner_company === 'string' ? { partner: row.ic_partner_company } : {}),
    ...(project !== undefined ? { project } : {}),
  };
}

/**
 * What `get_entry` sends back: the header and its lines, both named types.
 *
 * The Studio's Journal drawer is the surface that rendered "1000 undefined" in a live browser with
 * its unit test green, which is what an open `Result` buys: `result.entry` and `result.lines` were
 * `unknown`, so every field the drawer read off them was answered by an index signature rather than
 * by the engine. Declared, a field this payload does not carry is TS2339 at the drawer.
 */
export type GetEntryOk = {
  /** What a draft holds now, to send back with its save, post or deletion; null once it is posted. */
  readonly draftVersion: string | null;
  readonly entry: JournalEntryView;
  readonly lines: readonly JournalLineView[];
  /** The notes people and agents left on it, oldest first (`comment_entry`, and the words of a flag or an approval). */
  readonly notes: readonly JournalEntryNote[];
  /** Notes their author took back (`withdraw_note`); they stay on record. */
  readonly withdrawnNotes: readonly JournalEntryNote[];
  /** Who takes this entry back when `reverse_entry` refuses it (a bank line, a document's own cancel); null: reverse it here. */
  readonly reversalOwner: ReversalOwner | null;
  /** Where its receipts are filed (`files_list_linked`): on the entry itself, or on the record it was booked from. */
  readonly receiptRecords: readonly { readonly kind: string; readonly id: string }[];
};

/**
 * A note somebody left on an entry (journal-2): the text of an A25 review event. Review metadata beside the
 * books, never part of them, so it reads as hard as the entry itself (`review_status` answers the same way).
 */
export type JournalEntryNote = {
  readonly id: string;
  /** Null with `textHidden` where the entry's own text is withheld from this seat: a note there can name the payer too. */
  readonly text: string | null;
  readonly textHidden?: true;
  /** `comment`, or `flag` / `approve` when the note came with that act. */
  readonly kind: string;
  readonly by: string | null;
  /** `prepare` when TILL's own period preparation left it, else `manual`. */
  readonly source: string;
  readonly at: string;
};

/** The notes on one entry, oldest first (§H-TENANT): those that stand, or those taken back (A25 §11). */
function notesOfEntry(ctx: WorkspaceContext, entryId: string, withdrawn = false): JournalEntryNote[] {
  const notes = ctx.store.db
    .prepare(
      `SELECT r.id, r.comment AS text, r.kind, r.reviewer AS by, r.source, r.created_at AS at FROM entry_review r
        WHERE r.workspace_id = ? AND r.entry_id = ? AND r.comment IS NOT NULL AND r.comment <> ''
          AND ${withdrawn ? '' : 'NOT '}(${noteWithdrawnSql('r')})
        ORDER BY r.created_at ASC, r.rowid ASC`,
    )
    .all(ctx.workspaceId, entryId) as JournalEntryNote[];
  // What TILL's own preparation wrote names a rule, never a person.
  return entryTextHidden(ctx)(entryId) ? notes.map((n) => (n.source === 'prepare' ? n : { ...n, text: null, textHidden: true as const })) : notes;
}

/**
 * The entry and its lines, nothing else: what the engine's own acts read back. `get_entry` tells more about it, from
 * records an act must not depend on (an approved card is pinned to what its act reads).
 */
export function readEntry(ctx: WorkspaceContext, input: { entryId: string }): Result<Pick<GetEntryOk, 'entry' | 'lines'>> {
  const guard = requireString(input.entryId, 'entryId');
  if (guard) return guard;

  const row = ctx.store.db
    .prepare(
      `SELECT journal_entry.*,
              (SELECT display FROM journal_entry_number
                WHERE journal_entry_number.entry_id = journal_entry.id
                  AND journal_entry_number.workspace_id = journal_entry.workspace_id) AS entry_number
         FROM journal_entry WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, input.entryId) as EntryRow | undefined;
  if (row === undefined) {
    return err('not_found', { entryId: input.entryId });
  }
  const lines = ctx.store.db
    .prepare('SELECT * FROM journal_line WHERE entry_id = ? ORDER BY rowid')
    .all(input.entryId) as LineRow[];
  // Read ONCE for the whole entry, as `listJournal` does for the whole list: the base currency is a
  // workspace fact, not a per-row one. The label rides the LINE because the figure it denominates
  // does; an entry with no lines therefore states no base currency at all, which is the same answer
  // `list_journal` gives an empty entry and for the same reason. Denominating a zero nobody entered
  // would be the engine making exactly the guess the label exists to stop.
  const baseCurrency = baseCurrencyOf(ctx);
  const projects = projectsOfEntry(ctx, input.entryId);
  return ok({ entry: mapEntry(row, entryTextHidden(ctx)), lines: lines.map((line) => mapLine(line, baseCurrency, projects.get(line.id))) });
}

export function getEntry(ctx: WorkspaceContext, input: { entryId: string }): Result<GetEntryOk> {
  const read = readEntry(ctx, input);
  if (!read.ok) return read;
  const { entry, lines } = read;
  const { entryId } = input;
  return ok({ entry, lines, draftVersion: draftVersionOf(ctx, entryId), notes: notesOfEntry(ctx, entryId), withdrawnNotes: notesOfEntry(ctx, entryId, true), reversalOwner: reversalOwnerOf(ctx, entryId), receiptRecords: receiptPlacesOf(ctx, entryId) });
}

export interface JournalFilter extends JournalQueryInput {
  from?: string;
  to?: string;
  /** The account, by id or by its number (`1020`). */
  account?: string;
  source?: string;
  status?: string;
  /**
   * The Belegnummer (A02 §4b.6): an exact match on its display (`2026-0007`, `B17`), or, when the value
   * is a plain integer, every entry whose number is that integer in any series (`7` finds `2026-0007`).
   */
  number?: string;
  savedViewId?: string;
  /** Put the facts of A02 §4c on every row of a plain list too. A search, a filter, an order, a fold or a page has them anyway. */
  facts?: boolean;
}

type EntrySides = { debit: JournalListAccount | null; credit: JournalListAccount | null };

/**
 * The Soll and the Haben account of every entry the journal list's WHERE matches, in ONE read.
 *
 * Ranked by the BASE amounts: one currency per entry makes that the same order as the transaction
 * amounts, and a line that moves only the books (a rate difference, zero in the transaction currency)
 * still counts on its side. `where` and `params` are the list's own, workspace fence included, and the
 * account join carries the fence again (§H-TENANT). CROSS JOIN keeps SQLite on the entries' own lines: left to
 * choose, it walked every line of the book from the accounts, for a list of one row too.
 *
 * `taxLegs: false` leaves a MWST leg beside another leg out, as `journalFacts.sideOf` does: the journal's own reads
 * then name one and the same account for an entry, with the facts of A02 §4c or without them.
 */
export function sidesOfEntries(ctx: WorkspaceContext, where: string, params: readonly (string | number)[], opts: { taxLegs: boolean } = { taxLegs: true }): Map<string, EntrySides> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.entry_id, l.account_id, a.number, a.name,
              SUM(l.base_debit_minor) AS base_debit, SUM(l.debit_minor) AS debit,
              SUM(l.base_credit_minor) AS base_credit, SUM(l.credit_minor) AS credit,
              MAX(l.base_debit_minor > 0 OR l.debit_minor > 0) AS on_debit,
              MAX(l.base_credit_minor > 0 OR l.credit_minor > 0) AS on_credit
         FROM journal_line l
        CROSS JOIN account a ON a.id = l.account_id AND a.workspace_id = ?
        WHERE l.entry_id IN (SELECT id FROM journal_entry WHERE ${where})
        GROUP BY l.entry_id, l.account_id`,
    )
    .all(ctx.workspaceId, ...params) as {
    entry_id: string;
    account_id: string;
    number: string;
    name: string;
    base_debit: number;
    debit: number;
    base_credit: number;
    credit: number;
    on_debit: number;
    on_credit: number;
  }[];
  const byEntry = new Map<string, typeof rows>();
  for (const row of rows) {
    const held = byEntry.get(row.entry_id);
    if (held === undefined) byEntry.set(row.entry_id, [row]);
    else held.push(row);
  }
  const sideOf = (all: typeof rows, base: 'base_debit' | 'base_credit', here: 'on_debit' | 'on_credit'): JournalListAccount | null => {
    // Most of the side leads; at equal amounts the lowest account number does (`tieOrder.ts`), never the place of a line.
    const on = all.filter((r) => r[here] === 1).sort((a, b) => b[base] - a[base] || compareTie(a, b));
    const own = opts.taxLegs ? on : on.filter((r) => !VAT_LEG_NUMBERS.has(r.number));
    const counted = own.length > 0 ? own : on;
    const main = counted[0];
    return main === undefined ? null : { accountId: main.account_id, number: main.number, name: main.name, more: counted.length - 1 };
  };
  return new Map([...byEntry].map(([id, all]) => [id, { debit: sideOf(all, 'base_debit', 'on_debit'), credit: sideOf(all, 'base_credit', 'on_credit') }]));
}

/**
 * What `list_journal` sends back: the matching entries, newest first unless a `sort` says otherwise. `count` (every
 * match, not only this page) and `nextCursor` come with a `limit`; `ignoredTerms` only when a head's text held a term
 * that says nothing for its column.
 */
export type ListJournalOk = {
  readonly entries: readonly (JournalListHeader & Pick<JournalFacts, 'debitAccount' | 'creditAccount'> & Partial<JournalFacts>)[];
  readonly count?: number;
  readonly nextCursor?: string | null;
  readonly ignoredTerms?: Partial<Record<JournalColumn, string[]>>;
};

/** The entries the filters of the WHERE clause leave, newest first, and how to read the facts and legs of any of them. */
/** `plain` and `withFacts` name the accounts of a side; `rows` alone does not, so nothing is read twice. */
type JournalRead = { rows: JournalListHeader[]; plain: () => (JournalListHeader & Pick<JournalFacts, 'debitAccount' | 'creditAccount'>)[]; withFacts: (rows: readonly JournalListHeader[]) => JournalRowRead[] };

function readRows(ctx: WorkspaceContext, filter: JournalFilter): Result<JournalRead> {
  const guard =
    optionalText(filter.from, 'from') ??
    optionalText(filter.to, 'to') ??
    optionalText(filter.account, 'account') ??
    optionalText(filter.source, 'source') ??
    optionalText(filter.status, 'status') ??
    optionalText(filter.number, 'number');
  if (guard) return guard;

  const clauses = ['workspace_id = ?'];
  const params: (string | number)[] = [ctx.workspaceId];
  if (filter.from !== undefined) {
    clauses.push('date >= ?');
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    clauses.push('date <= ?');
    params.push(filter.to);
  }
  if (filter.source !== undefined) {
    clauses.push('source = ?');
    params.push(filter.source);
  }
  if (filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.account !== undefined) {
    // A person types the number they see (1020), an agent may send the id: both name the account, as in
    // `exportJournal`. A04's resolver is the workspace fence here (id first, then number), so another
    // workspace's account never resolves, and a value naming no account matches no entry.
    const account = resolveAccountReference(ctx, filter.account.trim());
    if (account === undefined) return ok({ rows: [], plain: () => [], withFacts: () => [] });
    clauses.push('id IN (SELECT entry_id FROM journal_line WHERE account_id = ?)');
    params.push(account.id);
  }
  if (filter.number !== undefined) {
    const wanted = filter.number.trim();
    const asInteger = plainIntegerOf(wanted);
    clauses.push(
      asInteger === null
        ? 'id IN (SELECT entry_id FROM journal_entry_number WHERE workspace_id = ? AND display = ?)'
        : 'id IN (SELECT entry_id FROM journal_entry_number WHERE workspace_id = ? AND (display = ? OR number = ?))',
    );
    params.push(ctx.workspaceId, wanted);
    if (asInteger !== null) params.push(asInteger);
  }
  // §H-FX, derived per row and never persisted (see `mapJournalEntry`):
  //  - `currency` off the entry's first line, which speaks for all of them because one write stamps
  //    one currency on the whole entry. NULL when the entry has no lines.
  //  - `base_total_minor` and `fx_rate` only from POSTED rows. A draft's `base_debit_minor` is a
  //    literal copy of `debit_minor` written with no rate behind it, so summing it would report a
  //    conversion that never happened; the correlated `journal_entry.status` fence makes the
  //    subquery match nothing and hand back NULL instead.
  //  - the rate is taken off the rows rather than re-resolved, for the same reason A10 does it: a
  //    rate imported after the fact would otherwise reprice an entry that is already in the books.
  const rows = ctx.store.db
    .prepare(
      `SELECT journal_entry.*,
              (SELECT COALESCE(SUM(debit_minor), 0)
                 FROM journal_line
                WHERE journal_line.entry_id = journal_entry.id) AS total_minor,
              (SELECT currency
                 FROM journal_line
                WHERE journal_line.entry_id = journal_entry.id
                ORDER BY rowid LIMIT 1) AS currency,
              (SELECT SUM(base_debit_minor)
                 FROM journal_line
                WHERE journal_line.entry_id = journal_entry.id
                  AND journal_entry.status = 'posted') AS base_total_minor,
              (SELECT fx_rate
                 FROM journal_line
                WHERE journal_line.entry_id = journal_entry.id
                  AND journal_entry.status = 'posted'
                  AND fx_rate IS NOT NULL
                ORDER BY rowid LIMIT 1) AS fx_rate,
              (SELECT display FROM journal_entry_number
                WHERE journal_entry_number.entry_id = journal_entry.id
                  AND journal_entry_number.workspace_id = journal_entry.workspace_id) AS entry_number
         FROM journal_entry
        WHERE ${clauses.join(' AND ')}
        ORDER BY date DESC, created_at DESC, id DESC`,
    )
    .all(...params) as JournalListRow[];
  // Read ONCE for the whole list, not per row: the base currency is a workspace fact, and it is
  // locked the moment anything posts (`needs_empty_ledger` in updateWorkspace), so for a posted
  // entry it is provably the currency the ledger converted into and not merely today's setting.
  const baseCurrency = baseCurrencyOf(ctx);
  const hidden = entryTextHidden(ctx);
  const read: JournalRead = {
    rows: rows.map((row) => mapJournalEntry(row, baseCurrency, hidden)),
    plain: () => {
      const sides = sidesOfEntries(ctx, clauses.join(' AND '), params, { taxLegs: false });
      return read.rows.map((entry) => ({ ...entry, debitAccount: sides.get(entry.id)?.debit ?? null, creditAccount: sides.get(entry.id)?.credit ?? null }));
    },
    withFacts: (some) => {
      const facts = journalFacts(ctx, some, hidden);
      return some.map((entry) => {
        const read = facts.get(entry.id) as NonNullable<ReturnType<typeof facts.get>>;
        return { entry: { ...entry, ...read.facts }, legs: read.legs };
      });
    },
  };
  return ok(read);
}

export function listJournal(ctx: WorkspaceContext, filter: JournalFilter = {}): Result<ListJournalOk> {
  // The G00 seam, one unconditional call, exactly as `listDocuments` makes it (F5 retrofit: the
  // `journal_entry` kind could store views that no verb applied).
  const viewed = applySavedView(ctx, 'journal_entry', filter);
  if (!viewed.ok) return viewed;
  const read = readJournalQuery(ctx, viewed.filter);
  if (!read.ok) return read;
  const all = readRows(ctx, viewed.filter);
  if (!all.ok) return all;
  const { query } = read;
  const { facts } = viewed.filter;
  if (facts !== undefined && typeof facts !== 'boolean') return err('invalid_input', { field: 'facts' });
  const { rows, plain, withFacts } = all;
  const ignored = Object.keys(query.ignoredTerms).length > 0 ? { ignoredTerms: query.ignoredTerms } : {};
  const entriesOf = (read: readonly JournalRowRead[]): JournalListEntry[] => read.map((r) => r.entry);
  if (!query.active) {
    // Nothing is asked of the facts, so only the rows that go out are read for them, and a plain list for none.
    if (query.page === null) return ok({ entries: facts === true ? entriesOf(withFacts(rows)) : plain(), ...ignored });
    const page = pageOf(query, rows, query.page, (entry) => dayPlaceOf(entry));
    return ok({ entries: entriesOf(withFacts(page.items)), count: rows.length, nextCursor: page.nextCursor, ...ignored });
  }
  const matched = queryRows(query, withFacts(rows));
  if (query.page === null) return ok({ entries: entriesOf(matched), ...ignored });
  const page = pageOf(query, matched, query.page, (r) => placeOf(query, r));
  return ok({ entries: entriesOf(page.items), count: matched.length, nextCursor: page.nextCursor, ...ignored });
}

/** What `journal_summary` sends back: the counts and sums of the WHOLE answer, whatever page of it is on screen. */
export type JournalSummaryOk = JournalSummaryRead & {
  /** What every `sum` is in: the workspace base currency. */
  readonly baseCurrency: string;
  /** Folds and single entries in one order; paged by `limit` and `cursor`. */
  readonly items: readonly JournalItem[];
  readonly itemCount: number;
  readonly nextCursor: string | null;
  readonly ignoredTerms?: Partial<Record<JournalColumn, string[]>>;
};

export interface JournalSummaryInput extends JournalFilter {
  /** From how many equal bookings on they fold into one line (default 3; 0 never folds). */
  foldFrom?: number;
}

/** The items one page carries when none is asked for. */
const SUMMARY_PAGE = 200;

export function journalSummary(ctx: WorkspaceContext, input: JournalSummaryInput = {}): Result<JournalSummaryOk> {
  const viewed = applySavedView(ctx, 'journal_entry', input);
  if (!viewed.ok) return viewed;
  const filter = { ...viewed.filter, limit: viewed.filter.limit ?? SUMMARY_PAGE };
  const foldFrom = filter.foldFrom ?? 3;
  if (!Number.isInteger(foldFrom) || foldFrom < 0 || foldFrom === 1 || foldFrom > 1000) return err('invalid_input', { field: 'foldFrom', hint: '0, or 2 to 1000' });
  const read = readJournalQuery(ctx, filter);
  if (!read.ok) return read;
  const all = readRows(ctx, filter);
  if (!all.ok) return all;
  const { query } = read;
  const baseCurrency = baseCurrencyOf(ctx);
  const rows = all.withFacts(all.rows);
  const matched = queryRows(query, rows);
  const items = foldRows(query, matched, foldFrom);
  const asked = query.page as NonNullable<typeof query.page>;
  const folds = foldFrom === 0 ? null : foldsPrint(items);
  if (asked.after !== null && asked.folds !== folds) return err('stale_cursor', { hint: 'the folds changed since that page: read from the first page again' });
  const page = pageOf(query, items, asked, (i) => i.place, folds);
  return ok({
    ...summarise(query, rows, matched, baseCurrency),
    baseCurrency,
    items: page.items.map((i) => i.item),
    itemCount: items.length,
    nextCursor: page.nextCursor,
    ...(Object.keys(query.ignoredTerms).length > 0 ? { ignoredTerms: query.ignoredTerms } : {}),
  });
}
