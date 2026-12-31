/**
 * WHAT YOU APPROVED IS WHAT RUNS (critic N1, orchestrator ruling 11.10.2026): the content pin on a
 * drafted action.
 *
 * A Vorschlag stores the verb and its INPUT, and approving replays that input. For most governed verbs
 * the input names a record (`issue_invoice {invoiceId}`, `po_send {poId}`, `issue_dunning_run
 * {runId}`), so the replay acted on whatever that record held at approval time, not on what the
 * person saw. Measured: an agent proposed issuing a CHF 1,000 draft, rewrote the draft to CHF 99,999
 * through the ungoverned `update_document`, and the person's approval issued and posted CHF 99,999.
 *
 * THE PIN. When a Vorschlag is drafted for a verb in `PIN_FOR_VERB`, the records its input names are
 * read (tenant-scoped, content columns only, with their lines) TOGETHER WITH EVERY ROW THE ACT READS
 * LIVE when it executes (critic round 2, R2-B1/R2-B2): the counterparty contact (the email a send goes
 * to and the address a letter prints), the tax-code rows behind every line's code (the rate the VAT is
 * computed at), the items behind the lines (revenue account, cost, tracking), the employee and payee
 * behind an expense claim, the dunning configuration (fees, fee account, fee tax code), and so on.
 * All of it is reduced to one sha256 over a canonical JSON and stored on the `agent_action` row beside
 * the key figures the card shows (`VorschlagFigures`). At approval the digest is computed again; a
 * mismatch refuses `vorschlag_stale`, runs nothing, and marks the row `stale`.
 *
 * CONTENT COLUMNS, NOT WHOLE ROWS. Each record and each dependency lists the columns that ARE the
 * content of the act. Lifecycle columns a governed act writes itself (status, number, posted entry,
 * sent or generated stamps, recomputed VAT totals) are left out, so approving `issue_invoice` does not
 * make a pending `send_invoice` on the same invoice stale.
 *
 * THE CLASS IS HELD BY CONSTRUCTION, NOT BY REVIEW. `test/agent/vorschlag-pin.test.mjs` traces the
 * SQL every governed verb runs while its approval replays, and every table it reads that a FREE
 * (ungoverned) verb can change must be covered by the verb's pin (`pinnedTablesFor`), be classified
 * in `LIVE_READ_TABLES` with a reason why a free change cannot alter the act, or carry a per-verb
 * reason in `LIVE_READ_WAIVERS`. A new live read of a freely mutable table fails the suite.
 *
 * THE PAYMENT ACCOUNT (D252 item 1, the owner, 26.11.2026). What decides the account a bill or a reminder asks to be
 * paid into is pinned with the act that resolves or mails it: the bank accounts that can name it
 * (`payment_bank_accounts_document`, `payment_bank_accounts_run`: D252 critic F3 narrowed them to the accounts the mapping
 * names for the documents' currencies and the accounts held in a non-CHF currency they use), the account keys the act
 * reads as the values in force (`invoice_account_settings`, `reminder_issue_account_settings` (an issue and, since D255
 * round 2, every send), `payment_account_settings`), the company
 * IBAN (`WORKSPACE_IDENTITY`), and on a reminder run the party details and the account each item froze
 * (`dunning_item.party_snapshot` and `reminder_account`). A change of any of
 * them after the proposal makes the approval ask again. No new behaviour choice and no setting (D172): it is the
 * owner's rule that changed inputs invalidate an approval, read-only like every pin.
 *
 * THE RE-ISSUE RULES (D252 after D251, the owner: a re-issued letter is a new letter, resolved for the date printed
 * on it). A fee reversal re-issues the run's unsent letters under `dunning.refreeze` (hold or re-issue) and
 * `dunning.letter_date` (the date the letter prints, and so the date its account is resolved for), and a send does
 * so for a fee a raw Storno reversed before D169. Both keys are pinned with those acts as the values in force
 * (`REISSUE_SETTING_KEYS`), except the one a per-call override states.
 */

import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { computeLineTax } from '../vat/applyVat.js';
import { dueDateFor } from '../setup/paymentTerms.js';
import { ITEM_MONEY_COLUMNS } from '../sales/itemMoneyColumns.js';
import { getSetting } from '../settings/settings.js';
import { dunningLevelsOf } from '../dunning/config.js';
// D252 critic F5: the one source of the interest start, the letter date and the fee chain (leaves of the dunning engine).
import { interestInputs, letterDateOf, noteFor } from '../dunning/interest.js';
import { feeReversalOf, reversedByVerb } from '../dunning/feeChain.js';
// D255 item 1: what `issue_dunning_run` freezes on an item, computed by the issue's own functions (through a port:
// importing the engine here would make a module cycle).
import { dunningIssueFills } from './dunningIssueFills.js';
// D252 critic F3: which bank accounts can name a payment account, by the resolver's own leaves.
import { ACCOUNT_MAPPING_KEY, parseAccountMapping } from '../sales/accountMapping.js';
import { PAYMENT_PART_CURRENCIES } from '../sales/currencyAccount.js';

type Row = Record<string, unknown>;

/** One child table read with its parent (the lines of a document, the items of a run). */
interface ChildSpec {
  readonly table: string;
  /** The column naming the parent row. */
  readonly fk: string;
  /** The content columns of a line. */
  readonly columns: readonly string[];
  /** The column the lines are ordered by (`id` breaks ties), so the digest never depends on rowid. */
  readonly order: string;
  /**
   * D255 item 1: rewrites the digested lines so a column the act's own predecessor fills reads the same before and
   * after it (the D163 model on the parent row, `RecordSpec.normalize`, applied to the lines). Runs on the
   * tenant-scoped lines and the parent row; reads only inside the workspace. The keys a dependency is read by come
   * from the lines as stored, never from the rewritten ones.
   */
  readonly normalize?: (ctx: WorkspaceContext, parent: Row, lines: readonly Row[]) => Row[];
}

/**
 * Where a dependency's keys come from: a column of the record row, a column of one of its child
 * tables (every line), or, for a nested dependency, a column of the parent dependency's rows. D175
 * (critic D175-C2): or a field of every element of a JSON array stored in a column of the record row
 * (a Buchungsregel's `legs_json[].taxCode`), so what a stored recipe names is pinned like a child line.
 */
type KeySource =
  | { readonly row: string }
  | { readonly child: string; readonly column: string }
  | { readonly json: string; readonly field: string };

/**
 * A row set the act reads LIVE when it executes. `key` is the column of `table` the collected keys are
 * matched against (inside the workspace), so EVERY row under a key is read: a tax code's every
 * validity version, a new version inserted after the proposal included.
 */
export interface DepSpec {
  readonly table: string;
  readonly key: string;
  readonly from: KeySource;
  readonly columns: readonly string[];
  readonly deps?: readonly DepSpec[];
  /** The workspace row itself (no `workspace_id` column): read by the context's own tenant id. */
  readonly self?: true;
}

/** Where a figure on the card comes from. Every field is optional: an absent figure is not shown. */
interface FigureSpec {
  /** The record's own number, assigned when it is issued, sent or posted (a draft has none yet). */
  readonly number?: string;
  /** The counterparty: a contact id on the row, or on every line (a dunning run's debtors). */
  readonly contact?: KeySource;
  /** The amount column, on the row or summed over the first child table. */
  readonly amount?: { readonly column: string; readonly from: 'row' | 'children'; readonly basis: 'net' | 'amount' };
  /** The currency column (row or first child), or a fixed currency where the record is CHF base. */
  readonly currency?: { readonly column: string; readonly from: 'row' | 'children' } | { readonly fixed: string };
  /** Count the rows of the first child table as the card's "lines". */
  readonly countLines?: boolean;
  /** The VAT the act will compute: per line through `computeLineTax`, the issue path's own function. */
  readonly vatPreview?: {
    readonly amount: string;
    readonly taxCode: string;
    readonly supplyDate: string;
    /** D164: the record's own date column a line without a date of its own is priced at (`lineSupplyDate`). */
    readonly documentSupplyDate?: string;
    /**
     * C02 S5.4: a line whose flag column is 1 counts in no total (an optional quote position), so its VAT
     * is not part of the figure either; the net the card shows (`subtotal_minor`) already leaves it out.
     */
    readonly skipWhen?: string;
  };
  /** VAT and gross stored on the row itself (a vendor bill carries both). */
  readonly vatColumns?: { readonly tax: string; readonly gross: string };
}

export interface RecordSpec {
  readonly table: string;
  /** The column the pinned id is matched against (`id`, or `workspace_id` for a workspace setting). */
  readonly idColumn?: string;
  /** Every row under the id is read (a tax code's validity versions, a workspace's codes). */
  readonly many?: boolean;
  /** The workspace row itself (no `workspace_id` column): read by the context's own tenant id. */
  readonly self?: boolean;
  /** The content columns of the record itself, digested in this order. */
  readonly columns: readonly string[];
  readonly children?: readonly ChildSpec[];
  /** What the act reads live beside the record. */
  readonly deps?: readonly DepSpec[];
  readonly figures?: FigureSpec;
  /**
   * Rewrites the digested row so a column the act itself fills reads the same before and after the
   * act (D163: the due date an issue derives). Runs on the tenant-scoped row; reads only inside it.
   */
  readonly normalize?: (ctx: WorkspaceContext, row: Row) => Row;
  /**
   * D198 re-cut (Governance): a row filter on a `many` record, beside the id match (a fixed SQL condition on
   * the record's own columns and its parameters), so a record can pin a SLICE of a table: the workspace's
   * `settlement.*` setting rows of `workspace_setting`. Only literal SQL from this file reaches it.
   */
  readonly where?: { readonly sql: string; readonly params: readonly unknown[] };
  /**
   * D252: a slice of the workspace's settings, digested as the VALUE IN FORCE of each key (`getSetting`: the
   * stored override, else the registry default), never as the stored rows, so a reset to a value equal to the
   * default leaves the pin alone. Every key must be in this build's registry: an unknown or renamed key throws
   * (`getSetting`), so a pin can never silently stop covering a key (D252 critic F4).
   */
  readonly settings?: readonly string[];
  /**
   * D252: a value the act derives from several rows, digested as derived (the record's table and columns name what it
   * reads, for the schema test). Read-only and tenant-scoped like every pin read.
   */
  readonly derive?: (ctx: WorkspaceContext, id: string) => unknown;
}

// --- the dependency building blocks -----------------------------------------------------------------

/**
 * A contact as an act consumes it: who it is, where a letter goes, which email a send goes to, in
 * which language. The CRM tags (`roles`, `segments`) are not content of any act and stay out.
 */
const CONTACT_COLUMNS = [
  'party_role', 'name', 'address_street', 'address_house_no', 'address_zip', 'address_city', 'address_country',
  'vat_number', 'email', 'default_currency', 'payment_terms_days', 'archived', 'kind', 'company_contact_id', 'lang', 'merged_into_id',
] as const;
const contactVia = (from: KeySource): DepSpec => ({ table: 'contact', key: 'id', from, columns: CONTACT_COLUMNS });

/** Every validity version of a tax code: kind, rate, method, form line, active flag, start date. */
const TAX_CODE_COLUMNS = ['code', 'kind', 'rate_bp', 'method', 'esa_form_line', 'active', 'valid_from'] as const;
/** D175: what a Buchungsregel booking reads of an account it moves (a leg's or the Durchlaufkonto). */
const RULE_ACCOUNT_COLUMNS = ['id', 'number', 'type', 'archived'] as const;
const taxCodeVia = (from: KeySource): DepSpec => ({ table: 'tax_code', key: 'code', from, columns: TAX_CODE_COLUMNS });

/** An item as an act consumes it: revenue account, default code, cost, stock tracking. */
// D00 S6: the item's identity columns the pin keeps (`name`, `archived`) beside the ONE declared money list.
const ITEM_COLUMNS = ['name', 'archived', ...ITEM_MONEY_COLUMNS] as const;
const itemVia = (from: KeySource): DepSpec => ({ table: 'item', key: 'id', from, columns: ITEM_COLUMNS });

/**
 * Critic round 3 (N1): who the books belong to, as an issued invoice, its QR-bill, a reminder, a
 * delivery note, a purchase order or a pain.001 file PRINTS it. The free branches of
 * update_company_profile (name, legal form, UID) and set_creditor_profile (payee name and address) change
 * these without a Vorschlag, so an act that renders or transmits pins them.
 */
export const WORKSPACE_IDENTITY_COLUMNS = ['name', 'legal_form', 'uid', 'mwst_no', 'creditor_name', 'creditor_address', 'creditor_iban', 'email_relay'] as const;
const WORKSPACE_IDENTITY: DepSpec = { table: 'workspace', key: 'id', from: { row: 'workspace_id' }, self: true, columns: WORKSPACE_IDENTITY_COLUMNS };

const DOCUMENT_LINES: ChildSpec = {
  table: 'document_line',
  fk: 'document_id',
  // C02 S5a (D232): `optional` is content of a draft quote (it decides what counts and what the customer
  // may pick), so a pending quotes_send digests it like the price beside it.
  columns: ['position', 'item_id', 'description', 'quantity_milli', 'unit_price_minor', 'line_total_minor', 'tax_code', 'supply_date', 'supply_period_end', 'credited_line_position', 'optional'],
  order: 'position',
};

/**
 * The content columns of a sales document (subtotal; tax and total are recomputed at issue, A11 B-1).
 * D164: `supply_date`, the document-level Leistungsdatum every undated line is priced and posted at.
 */
const DOCUMENT_COLUMNS = ['type', 'contact_id', 'currency', 'subtotal_minor', 'supply_date', 'due_date', 'notes', 'intro', 'outro', 'valid_until', 'credited_document_id', 'source_document_id', 'deal_id', 'payment_terms_days'] as const;

/**
 * D163: the workspace default Zahlungsfrist. An invoice issued without a due date, and a bill or
 * expense recorded without one, falls due after the counterparty's own terms (`contact`, pinned with
 * the contact) else this default, read live at execution. `update_company_profile` changes it freely,
 * so every act that derives a due date pins it.
 */
const WORKSPACE_TERMS: DepSpec = { table: 'workspace', key: 'id', from: { row: 'workspace_id' }, self: true, columns: ['default_payment_terms_days'] };

/**
 * D163: an issue that finds no stored due date on an invoice WRITES the derived one in the same
 * statement as the number (`issueDueDate` in `core/sales/document.ts`), so the act changes a content
 * column the pin digests. Without this, approving `issue_invoice` turned a pending `send_invoice` on
 * the same invoice stale. (It was also argued as crash safety for the issue's own Vorschlag; since D165
 * that is the commit mark's job in `draftedActions.ts`, for every verb, and does not rest on this.)
 * The digest therefore reads the due date as the INTENT the draft carried: on an
 * issued invoice whose stored due date is exactly what the one derivation gives for its issue date
 * (the terms behind it are pinned beside it), the date reads as unset, which is what the draft held.
 * A blank due date reads as unset too, since the issue path treats it so. An explicit due date that
 * happens to equal the derived one reads as unset after the issue: that can only turn a pending OTHER
 * Vorschlag stale (the safe direction), never let a changed one through.
 */
function documentDueDateAsIntent(ctx: WorkspaceContext, row: Row): Row {
  const due = row.due_date;
  if (due === '') return { ...row, due_date: null };
  if (row.type !== 'invoice' || typeof due !== 'string' || typeof row.id !== 'string') return row;
  const state = ctx.store.db
    .prepare('SELECT status, issue_date FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, row.id) as { status: string; issue_date: string | null } | undefined;
  if (state === undefined || state.status === 'draft' || typeof state.issue_date !== 'string' || state.issue_date === '') return row;
  const contactId = typeof row.contact_id === 'string' ? row.contact_id : null;
  return dueDateFor(ctx, { contactId, documentDate: state.issue_date }) === due ? { ...row, due_date: null } : row;
}

/**
 * D252 (a re-issued letter is a new letter, resolved for the date printed on it): the date a debtor's letter in the
 * run prints is the run date, or, once a D174 re-issue under `dunning.letter_date = today` recorded it, the day of
 * that re-issue's audit row (`letterDateOf`, `../dunning/interest.ts`, the function a send renders and resolves the
 * account for). Digested as `letter_dates` (debtor -> date) beside the run's row, only for the debtors a re-issue
 * re-dated to a day other than the run date, so a run never re-dated digests as before. §H-TENANT on every read.
 */
function dunningRunLetterDates(ctx: WorkspaceContext, row: Row): Row {
  if (typeof row.id !== 'string' || typeof row.run_date !== 'string') return row;
  const run = { id: row.id, run_date: row.run_date };
  const debtors = ctx.store.db
    .prepare('SELECT DISTINCT debtor_id AS debtorId FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY debtor_id')
    .all(ctx.workspaceId, row.id) as { debtorId: string }[];
  // A re-issue dated the run's own day prints the run date, which the row already carries.
  const dates = debtors.map((d) => ({ debtorId: d.debtorId, date: letterDateOf(ctx, run, d.debtorId) })).filter((d) => d.date !== row.run_date);
  return dates.length === 0 ? row : { ...row, letter_dates: dates };
}

/**
 * D255 item 1 (the owner, 27.11.2026: a send drafted with its issue survives the issue). `issue_dunning_run` fills the
 * columns of every item it keeps that the letter prints or pays by: `party_snapshot` (D233), `demanded_fee_minor` (D73),
 * `reminder_account` (D251), `deadline_days` (the pay-by window, D233 US-A15.8) and the interest note's start and days
 * (`interest_from`, `interest_days`, D233 US-A15.9); the figures it restates (`overdue_minor`, `principal_minor`,
 * `interest_minor`) are digested as stored. So that approving the issue never stales a send drafted with it, each
 * filled column reads as the INTENT the draft carried. That is sound ONLY because every input the issue fills it from
 * is pinned with the send itself (D255 round 2, critic F1: the D251 modes and the interest keys were not, so a person
 * who changed one and issued directly made an approved send mail a letter nobody saw):
 *  - `party_snapshot`: the company identity and the debtors (`WORKSPACE_IDENTITY`, the contacts, on the run);
 *  - `demanded_fee_minor`: the item's `fee_minor` (a column here) and the setup that books it (`dunning_config`);
 *  - `reminder_account`: the company IBAN (that snapshot, or `WORKSPACE_IDENTITY`), the invoice's frozen account (its
 *    write-once `document_snapshot`), the bank accounts (`payment_bank_accounts_run`), the account keys AND the two
 *    D251 modes (`reminder_issue_account_settings`), and the run date (the run row);
 *  - `deadline_days`: the level's window (`dunning_config`);
 *  - `interest_from`, `interest_days`: the levels and rate (`dunning_config`), the interest keys
 *    (`dunning_interest_settings`) and the invoice's first reminder (computed from the book as it stands, below).
 * Two models, each comparing like with like at both ends of the approval:
 *  - the D163 model (`documentDueDateAsIntent`) for the first three: null when the column holds exactly what the issue
 *    writes from those inputs as they stand now (`partySnapshotNow` and `reminderAccountAtIssue`, the issue's own
 *    functions read through `./dunningIssueFills.ts`; `demanded_fee_minor` on a run not issued yet, or equal to the
 *    item's `fee_minor`, the fee booked at issue, C6);
 *  - what the letter WILL carry for the last three: on a run not issued yet, the value the issue computes now through
 *    its own functions (`dunningLevelsOf`, `interestInputs`, `noteFor`; the start does not depend on the principal);
 *    on an issued run, the value stored. So a send drafted before the issue and approved after it compares the draft's
 *    computation with what the issue froze.
 * Because every input is pinned, the two ends can only agree when the issue froze what the draft computed: a change
 * made and undone around the issue (a mode set and reset, a deadline changed and set back) leaves the inputs equal but
 * the stored column different, and the approval asks again. Anything else is digested as stored, so a real change
 * still stales the approval: a D174 re-issue (the demand drops to 0, the letter is re-dated: `letter_dates`), another
 * account or other party details written on the item. A fee a period lock deferred at issue leaves the demand at 0
 * beside a `fee_minor` above it, so a send drafted before such an issue asks again (the letter lost the fee the card
 * showed; the safe direction). An input that cannot be recomputed (a snapshot, an account or a note whose computation
 * throws, a level the setup lacks) is digested as stored, never guessed. Read-only, §H-TENANT on every read (the
 * engine functions read inside the workspace).
 *
 * An issued item holds the D251 mode it was issued under, while the recomputation reads the modes in force: a send of
 * an ISSUED run whose mode keys change asks again. Pinning the modes on every send over-pins that case, deliberately
 * (the safe direction, the orchestrator's ruling on round 2): the modes are pinned whatever the run's state, because a
 * pin that followed the state would flip at the issue and stale the natural pair.
 */
function dunningItemsAsIntent(ctx: WorkspaceContext, parent: Row, lines: readonly Row[]): Row[] {
  if (typeof parent.id !== 'string' || typeof parent.run_date !== 'string') return [...lines];
  const runDate = parent.run_date;
  const run = ctx.store.db.prepare('SELECT status FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, parent.id) as
    | { status: string }
    | undefined;
  const notIssued = run?.status === 'proposed';
  // On a run not issued yet: the window and the note the issue will freeze, as it computes them (`issueDunningRun`).
  const letterFills = notIssued ? issueLetterFills(ctx, lines, runDate) : undefined;
  // Before the run engine loaded there is nothing to recompute with: the columns are digested as stored (fail closed).
  const fills = dunningIssueFills();
  const snapshots = new Map<string, { json: string | null; profileIban: string | null } | 'unreadable'>();
  const snapshotOf = (debtorId: string): { json: string | null; profileIban: string | null } | 'unreadable' => {
    const seen = snapshots.get(debtorId);
    if (seen !== undefined) return seen;
    let now: { json: string | null; profileIban: string | null } | 'unreadable';
    try {
      if (fills === undefined) throw new Error('the dunning engine is not loaded');
      const snap = fills.partySnapshotNow(ctx, debtorId);
      // The IBAN the issue resolves the item's account from: the snapshot's, else the profile's (`issueUnit`).
      const profile = ctx.store.db.prepare('SELECT creditor_iban FROM workspace WHERE id = ?').get(ctx.workspaceId) as { creditor_iban: string | null } | undefined;
      now = { json: snap === null ? null : JSON.stringify(snap), profileIban: snap === null ? (profile?.creditor_iban ?? null) : snap.creditorIban };
    } catch {
      now = 'unreadable';
    }
    snapshots.set(debtorId, now);
    return now;
  };
  return lines.map((line) => {
    const out: Row = { ...line };
    if (notIssued || line.demanded_fee_minor === line.fee_minor) out.demanded_fee_minor = null;
    const debtorId = typeof line.debtor_id === 'string' ? line.debtor_id : null;
    const now = debtorId === null ? 'unreadable' : snapshotOf(debtorId);
    if (typeof line.party_snapshot === 'string' && now !== 'unreadable' && line.party_snapshot === now.json) out.party_snapshot = null;
    if (typeof line.reminder_account === 'string' && now !== 'unreadable' && typeof line.document_id === 'string' && typeof line.currency === 'string') {
      let expected: string | null | undefined;
      try {
        expected = fills?.reminderAccountAtIssue(
          ctx,
          { documentId: line.document_id, currency: line.currency, number: typeof line.number === 'string' ? line.number : null },
          now.profileIban,
          runDate,
        );
      } catch {
        expected = undefined;
      }
      if (expected === line.reminder_account) out.reminder_account = null;
    }
    const computed = letterFills === undefined || typeof line.document_id !== 'string' ? undefined : letterFills.get(line.document_id);
    if (computed !== undefined) {
      out.deadline_days = computed.deadlineDays;
      out.interest_from = computed.interestFrom;
      out.interest_days = computed.interestDays;
    }
    return out;
  });
}

/**
 * D255 round 2 (critic F1): what `issue_dunning_run` writes on each item of a PROPOSED run besides the figures, by
 * invoice: the pay-by window of the item's level in force (`deadline_days`) and the interest note's start and days at
 * the run date (`noteFor`, the issue's own function from `../dunning/interest.ts`, with the levels, the interest keys
 * and the first reminders as they stand). The note's start and days do not depend on the principal, so they are
 * computed on none. An item whose level the setup lacks, or a book on which the computation throws, gets no entry, and
 * its columns are digested as stored (the safe direction). §H-TENANT on every read.
 */
function issueLetterFills(
  ctx: WorkspaceContext,
  lines: readonly Row[],
  runDate: string,
): Map<string, { deadlineDays: number; interestFrom: string | null; interestDays: number | null }> {
  const out = new Map<string, { deadlineDays: number; interestFrom: string | null; interestDays: number | null }>();
  try {
    const levels = dunningLevelsOf(ctx);
    let interest: ReturnType<typeof interestInputs> | undefined;
    for (const line of lines) {
      if (typeof line.document_id !== 'string' || typeof line.level !== 'number') continue;
      const cfg = levels[line.level - 1];
      if (cfg === undefined) continue;
      const dueDate = typeof line.due_date === 'string' ? line.due_date : null;
      // The first reminders are read once, and only for a run with a note to compute.
      if (cfg.showInterest && interest === undefined) interest = interestInputs(ctx, levels);
      const note = interest === undefined ? { interestFrom: null, interestDays: null } : noteFor(ctx, interest, cfg, line.document_id, dueDate, runDate, 0);
      out.set(line.document_id, { deadlineDays: cfg.deadlineDays, interestFrom: note.interestFrom, interestDays: note.interestDays });
    }
  } catch {
    return new Map();
  }
  return out;
}

/**
 * D00 S4a (US-D00.18): what the set test at issue reads live, nested from a line's item: the set's components,
 * each component item (its base price, currency, code and kind) and that code's every version, and the set's
 * own currency. `item_components_set` and `update_item` are free, so a change between draft and approval of an
 * issue reads `vorschlag_stale`.
 */
const SET_COMPONENTS_VIA = (from: KeySource): DepSpec => ({
  table: 'item_component',
  key: 'set_item_id',
  from,
  columns: ['set_item_id', 'component_item_id', 'quantity_milli', 'position'],
  deps: [
    {
      table: 'item',
      key: 'id',
      from: { row: 'component_item_id' },
      columns: ['id', 'name', 'default_unit_price_minor', 'currency', 'default_tax_code', 'kind', 'archived'],
      deps: [taxCodeVia({ row: 'default_tax_code' })],
    },
    { table: 'item', key: 'id', from: { row: 'set_item_id' }, columns: ['id', 'currency'] },
  ],
});

/** A document and everything its issue or send reads live: the lines, the contact, the codes, the items. */
const DOCUMENT_DEPS: readonly DepSpec[] = [
  WORKSPACE_IDENTITY,
  WORKSPACE_TERMS,
  contactVia({ row: 'contact_id' }),
  taxCodeVia({ child: 'document_line', column: 'tax_code' }),
  itemVia({ child: 'document_line', column: 'item_id' }),
  SET_COMPONENTS_VIA({ child: 'document_line', column: 'item_id' }),
];

/** The purchase order a receipt or a match is checked against, with its lines and their items. */
const PO_AS_DEP = (from: KeySource): DepSpec => ({
  table: 'purchase_order',
  key: 'id',
  from,
  // D236 W3: `dropship` decides whether a receipt moves stock or delivers the sales lines.
  columns: ['id', 'supplier_contact_id', 'currency', 'total_rappen', 'fx_rate', 'status', 'dropship'],
  deps: [
    {
      table: 'po_line',
      key: 'po_id',
      from: { row: 'id' },
      columns: [
        'item_id', 'description', 'qty', 'unit_price_rappen', 'unit_price_base_rappen', 'tax_code', 'received_qty', 'billed_qty', 'sort',
        // D236 (e15, ek-line-decimal, ek-line-price-unit): the line math runs on the thousandths quantity, the
        // micro price and the Preiseinheit, and stores the totals; `qty` and `unit_price_rappen` are only their
        // rounded shadows, so 2.5 m changed to 2.9 m (both qty 3) must still void the proposal.
        'qty_milli', 'unit_price_micro', 'price_unit', 'line_total_rappen', 'line_total_base_rappen',
        'project_id', 'supplier_sku', 'expected_on',
        // D236 W3: a line in a purchase unit receives qty x factor stock units at cost / factor, and a drop-ship
        // line delivers its sales line instead of moving stock (poW3.ts stockQtyOf, dropshipLineOf).
        'purchase_unit', 'purchase_factor', 'so_line_id',
      ],
      deps: [itemVia({ row: 'item_id' })],
    },
  ],
});

/**
 * D252 item 1: the settings that decide which account a bill or a reminder is paid into (A11 US-A11.14, D250): the
 * mapping and the fallback, read by `resolveCreditorAccount` and `cutoverAccount` alike.
 */
export const PAYMENT_ACCOUNT_SETTING_KEYS = ['invoices.bank_account_by_currency', 'invoices.currency_account_fallback'] as const;

/**
 * D252 item 1: the keys an invoice's issue (and the live render of a `legacy_live` invoice's send) reads: the payment
 * account keys and whether it may go out without a payment part (US-A11.6). D270: and whether a line without a VAT code
 * is refused on the issue day (US-A11.22), so a drafted issue approved after that key was set to `allow` is void.
 */
export const INVOICE_ACCOUNT_SETTING_KEYS = [
  ...PAYMENT_ACCOUNT_SETTING_KEYS,
  'invoices.issue_without_payment_part',
  'invoices.issue_without_tax_code',
] as const;

/**
 * D252 item 1, narrowed by D252 critic F3: the keys a reminder SEND reads at its render: the payment account keys and the
 * reminder of an invoice issued without a payment part (`dunning.frozen_null_account`, D232, read at each render). Not
 * `invoices.issue_without_payment_part` (no dunning verb reads it). A send READS no D251 mode (the issue stores the mode
 * on each item, and every later read follows the stored one), but since D255 round 2 it PINS them all the same, with the
 * issue's set (`REMINDER_ISSUE_ACCOUNT_SETTING_KEYS`): a send drafted before its issue digests the account the issue
 * will freeze as computed under them.
 */
export const REMINDER_ACCOUNT_SETTING_KEYS = [...PAYMENT_ACCOUNT_SETTING_KEYS, 'dunning.frozen_null_account'] as const;

/**
 * D252 item 1: the keys a reminder ISSUE reads: the send's, and the two D251 modes it stores on each item. D255 round 2
 * (critic F1): pinned with every reminder send too.
 */
export const REMINDER_ISSUE_ACCOUNT_SETTING_KEYS = [
  ...REMINDER_ACCOUNT_SETTING_KEYS,
  'dunning.legacy_reminder_account',
  'dunning.reminder_account_after_cutover',
] as const;

/**
 * D252, after D251 (the owner, 26.11.2026: a re-issued letter is a new letter, resolved for the date printed on it):
 * the D174 rules a re-issue of a run's unsent letters runs under. `dunning.refreeze` decides whether the unsent
 * letters are re-issued at all (`re-issue`: they re-take the party details and re-resolve the account (D251);
 * `hold`: they stand as frozen and send holds them), and `dunning.letter_date` decides the date a re-issued letter
 * prints, which is the date its account is resolved for (the SIX IG v2.4 cutover of 14.11.2026). Each is its own
 * record, so a per-call override of one (`refreeze`, `letterDate`) leaves the other pinned.
 */
export const REISSUE_SETTING_KEYS = ['dunning.refreeze', 'dunning.letter_date'] as const;

/**
 * D252 after D251: the keys `issue_dunning_run` restates each item's Verzugszins note from (D233, US-A15.9) before it
 * freezes it: where the note starts (`dunning.interest_from`) and which first reminder it counts from
 * (`dunning.interest_first_reminder`). The rate, the levels' show-interest flag and the deadline window are the
 * dunning setup, pinned with the run (`dunning_config`). A fee reversal reads the frozen note, never these. D255 round 2
 * (critic F1): a send pins them too, on every run, because a send drafted before its issue digests the note the issue
 * will freeze as computed from them (`dunningItemsAsIntent`); a send of an issued run over-pins (the safe direction).
 */
export const INTEREST_SETTING_KEYS = ['dunning.interest_from', 'dunning.interest_first_reminder'] as const;

/**
 * THE RECORDS a pinned verb consumes, keyed by a short kind. Columns were read off the tables' DDL;
 * every table here carries `workspace_id`, which the suite asserts, so §H-TENANT holds on every read.
 */
export const PIN_RECORDS = {
  document: {
    table: 'document',
    columns: DOCUMENT_COLUMNS,
    children: [DOCUMENT_LINES],
    deps: DOCUMENT_DEPS,
    normalize: documentDueDateAsIntent,
    figures: {
      number: 'number',
      contact: { row: 'contact_id' },
      amount: { column: 'subtotal_minor', from: 'row', basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
      vatPreview: { amount: 'line_total_minor', taxCode: 'tax_code', supplyDate: 'supply_date', documentSupplyDate: 'supply_date', skipWhen: 'optional' },
    },
  },
  purchase_order: {
    table: 'purchase_order',
    columns: [
      'supplier_contact_id', 'currency', 'total_rappen', 'fx_rate', 'expected_on', 'note',
      // D236: what the sent order PRINTS (poPdf.ts modelOf) and where a receipt from it lands (receipt_record
      // takes the order's location). po_upsert changes every one freely on a draft.
      'order_date', 'supplier_reference', 'deliver_to_kind', 'deliver_to_contact_id', 'deliver_to_text', 'location_id',
      'payment_terms_days', 'incoterm', 'incoterm_place', 'ship_via', 'header_text', 'footer_text', 'language',
      // D236 W3: a drop-ship order's receipt delivers the sales lines instead of moving stock.
      'dropship',
    ],
    children: [
      {
        table: 'po_line',
        fk: 'po_id',
        columns: [
          'item_id', 'description', 'qty', 'unit_price_rappen', 'tax_code', 'project_id', 'sort',
          // D236: the line money the order prints and a receipt or a match prices from (see PO_AS_DEP), the
          // printed supplier SKU and line date, and the quantities a receipt and a match measure against.
          'qty_milli', 'unit_price_micro', 'price_unit', 'line_total_rappen', 'line_total_base_rappen', 'unit_price_base_rappen',
          'supplier_sku', 'expected_on', 'received_qty', 'billed_qty',
          // D236 W3: the purchase unit the order prints and the factor a receipt books stock units by; the sales
          // line a drop-ship receipt delivers.
          'purchase_unit', 'purchase_factor', 'so_line_id',
        ],
        order: 'sort',
      },
    ],
    deps: [
      WORKSPACE_IDENTITY,
      contactVia({ row: 'supplier_contact_id' }),
      itemVia({ child: 'po_line', column: 'item_id' }),
      taxCodeVia({ child: 'po_line', column: 'tax_code' }),
      // What a match consumes: the receipts against the order and their lines (held lines included).
      { table: 'goods_receipt_doc', key: 'po_id', from: { row: 'id' }, columns: ['id', 'status', 'received_at'] },
      {
        table: 'goods_receipt_doc_line',
        key: 'po_id',
        from: { row: 'id' },
        // D236 (ek-gr-fx): the rate the line's unit cost was converted at, and its basis; the line's frozen CHF value.
        columns: ['gr_id', 'po_line_id', 'item_id', 'qty', 'unit_cost_rappen', 'inspection_status', 'billed_qty', 'over_receipt_qty', 'fx_rate', 'fx_rate_basis', 'value_rappen'],
      },
    ],
    figures: {
      number: 'number',
      contact: { row: 'supplier_contact_id' },
      amount: { column: 'total_rappen', from: 'row', basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  goods_receipt: {
    table: 'goods_receipt_doc',
    columns: ['po_id', 'supplier_contact_id', 'received_at', 'default_location_id', 'note'],
    children: [
      {
        table: 'goods_receipt_doc_line',
        fk: 'gr_id',
        columns: [
          'line_no', 'po_line_id', 'item_id', 'description', 'qty', 'unit_cost_rappen', 'location_id', 'lot_id', 'serial_id', 'inspection_status', 'note',
          // D236 (ek-gr-fx): the rate the unit cost was converted at, and its basis (goods_receipt_upsert_lines);
          // ek-ch-unit-precision: the line's CHF value, rounded once (written by the same verb).
          'fx_rate', 'fx_rate_basis', 'value_rappen',
        ],
        order: 'line_no',
      },
    ],
    deps: [PO_AS_DEP({ row: 'po_id' }), itemVia({ child: 'goods_receipt_doc_line', column: 'item_id' }), contactVia({ row: 'supplier_contact_id' })],
    figures: { number: 'number', contact: { row: 'supplier_contact_id' }, countLines: true },
  },
  // D236 Einkauf (A55 supplier returns): what a send acts on. The draft return and its lines (freely edited by
  // supplier_return_update), the receipt it returns from and its lines (the quantity bound and the cost), the order
  // and its lines (the quantity it gives back), the items it moves and the supplier.
  supplier_return: {
    table: 'supplier_return',
    columns: ['kind', 'gr_id', 'po_id', 'agreement_id', 'supplier_contact_id', 'return_date', 'reason_code', 'note', 'currency', 'expected_net_minor', 'expected_tax_minor', 'expected_gross_minor', 'expected_base_net_rappen'],
    children: [
      {
        table: 'supplier_return_line',
        fk: 'return_id',
        columns: ['line_no', 'gr_line_id', 'po_line_id', 'item_id', 'description', 'qty', 'unit_cost_rappen', 'tax_code', 'location_id', 'lot_id', 'serial_id', 'reason_code', 'volume_base_rappen', 'expected_net_minor', 'expected_tax_minor', 'expected_gross_minor', 'base_net_rappen'],
        order: 'line_no',
      },
    ],
    deps: [
      PO_AS_DEP({ row: 'po_id' }),
      itemVia({ child: 'supplier_return_line', column: 'item_id' }),
      contactVia({ row: 'supplier_contact_id' }),
      { table: 'goods_receipt_doc', key: 'id', from: { row: 'gr_id' }, columns: ['id', 'status', 'received_at', 'po_id', 'supplier_contact_id'] },
      {
        table: 'goods_receipt_doc_line',
        key: 'gr_id',
        from: { row: 'gr_id' },
        columns: ['id', 'po_line_id', 'item_id', 'qty', 'unit_cost_rappen', 'location_id', 'lot_id', 'serial_id', 'inspection_status', 'movement_id', 'trail_line_id', 'recognised_at', 'reversal_trail_line_id', 'tax_code', 'value_rappen'],
      },
    ],
    figures: { number: 'number', contact: { row: 'supplier_contact_id' }, countLines: true },
  },
  payment_batch: {
    table: 'payment_batch',
    // The debtor name and IBAN the file carries are frozen on the batch at creation (A18 critic r1 C2).
    columns: ['bank_account_id', 'execution_date', 'debtor_name', 'debtor_iban'],
    children: [
      {
        table: 'payment_batch_item',
        fk: 'batch_id',
        columns: ['vendor_bill_id', 'vendor_id', 'amount_minor', 'currency', 'creditor_iban', 'reference_kind', 'reference_value', 'creditor_name'],
        order: 'created_at',
      },
    ],
    // The payees' addresses go into the pain.001 file, beside the debtor (the workspace) it names.
    deps: [WORKSPACE_IDENTITY, contactVia({ child: 'payment_batch_item', column: 'vendor_id' })],
    figures: {
      contact: { child: 'payment_batch_item', column: 'vendor_id' },
      amount: { column: 'amount_minor', from: 'children', basis: 'amount' },
      currency: { column: 'currency', from: 'children' },
      countLines: true,
    },
  },
  dunning_run: {
    table: 'dunning_run',
    columns: ['run_date'],
    // An item's principal_minor and demanded_fee_minor are rewritten at issue (D73); they were kept out of the item
    // digest until D252 and D255 round 2 digested them (as stored and as intent, below).
    // D252: the date each debtor's letter prints when a re-issue re-dated it (`letterDateOf`), derived per debtor.
    normalize: dunningRunLetterDates,
    children: [
      {
        table: 'dunning_item',
        fk: 'run_id',
        // D252 item 1: `party_snapshot` (the creditor block, the company IBAN, the debtor block and the locale
        // the letter froze, D233) and `reminder_account` (the account and mode the item froze, D251) are what a
        // send mails. A D174 re-issue rewrites both on an unsent letter, so a send approved after one asks again.
        // D252: and `demanded_fee_minor`, the fee the frozen letter asks for (D73), which a D174 re-issue zeroes:
        // an approved send of a letter with the fee asks again once the letter it mails no longer carries it.
        // D255 item 1: the three read as intent where the issue filled them from pinned inputs
        // (`dunningItemsAsIntent`), so approving the issue never stales a send drafted with it. `number` is the
        // invoice number the letter prints and its reference is built from (the account's resolution reads it).
        // D255 round 2 (critic F1): and what else the issue freezes and the letter prints: the pay-by window
        // (`deadline_days`, "zahlbar bis") and the interest note's start (`interest_from`, "seit") and days, each
        // digested as what the letter will carry (computed on a proposed run, stored on an issued one), and the
        // principal the letter splits the open amount by (`principal_minor`, "offen ..., zzgl. bereits verrechnete
        // Mahngebühren"), restated on the live open item like `overdue_minor` and digested as stored like it: a
        // partial credit note between the proposal and the issue leaves the open amount and moves the principal.
        columns: [
          'document_id', 'debtor_id', 'number', 'level', 'currency', 'overdue_minor', 'principal_minor', 'fee_minor', 'interest_minor', 'due_date', 'days_overdue',
          'party_snapshot', 'demanded_fee_minor', 'reminder_account', 'deadline_days', 'interest_from', 'interest_days',
        ],
        normalize: dunningItemsAsIntent,
        order: 'document_id',
      },
    ],
    // The debtors (the email a reminder goes to, the address it prints), and the dunning setup the
    // issue reads: fee, fee income account, fee tax code (and that code's rate), interest, template.
    deps: [
      WORKSPACE_IDENTITY,
      contactVia({ child: 'dunning_item', column: 'debtor_id' }),
      // The invoices dunned: issued and frozen, read for the figures the letter restates.
      {
        table: 'document',
        key: 'id',
        from: { child: 'dunning_item', column: 'document_id' },
        columns: ['type', 'number', 'contact_id', 'currency', 'total_minor', 'due_date', 'issue_date'],
      },
      {
        table: 'dunning_config',
        key: 'workspace_id',
        from: { row: 'workspace_id' },
        columns: ['level', 'days_overdue', 'min_interval_days', 'deadline_days', 'fee_minor', 'book_fee', 'fee_income_account_id', 'tax_code', 'show_interest', 'interest_bp', 'template_key'],
        deps: [taxCodeVia({ row: 'tax_code' })],
      },
    ],
    figures: {
      contact: { child: 'dunning_item', column: 'debtor_id' },
      amount: { column: 'overdue_minor', from: 'children', basis: 'amount' },
      currency: { column: 'currency', from: 'children' },
      countLines: true,
    },
  },
  vendor_bill: {
    table: 'vendor_bill',
    columns: ['contact_id', 'bill_date', 'due_date', 'supply_date', 'vendor_reference', 'currency', 'amount_is_gross', 'net_minor', 'tax_code', 'tax_amount_minor', 'gross_minor', 'payable_minor', 'expense_account_id', 'cost_center_id', 'project_id', 'fx_rate'],
    deps: [contactVia({ row: 'contact_id' }), taxCodeVia({ row: 'tax_code' })],
    figures: {
      contact: { row: 'contact_id' },
      amount: { column: 'net_minor', from: 'row', basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      vatColumns: { tax: 'tax_amount_minor', gross: 'gross_minor' },
    },
  },
  accrual: {
    table: 'accrual',
    columns: ['kind', 'period_end', 'reversal_date', 'amount_minor', 'balance_account_id', 'contra_account_id', 'cost_center_id', 'description', 'source_ref'],
    figures: { amount: { column: 'amount_minor', from: 'row', basis: 'amount' }, currency: { fixed: 'CHF' } },
  },
  provision: {
    table: 'provision',
    columns: ['reason', 'period_end', 'amount_minor', 'provision_account_id', 'expense_account_id', 'description'],
    figures: { amount: { column: 'amount_minor', from: 'row', basis: 'amount' }, currency: { fixed: 'CHF' } },
  },
  expense_claim: {
    table: 'expense_claim',
    columns: ['employee_id', 'title', 'currency'],
    children: [
      {
        table: 'expense_line',
        fk: 'claim_id',
        columns: ['expense_date', 'category', 'description', 'amount_minor', 'currency', 'fx_rate', 'tax_code', 'tax_amount_minor', 'expense_account_id', 'cost_center_id', 'project_id', 'receipt_document_id'],
        order: 'expense_date',
      },
    ],
    // N-c: the reimbursement follows the employee's payee contact live (hr_employee_upsert is free).
    deps: [
      {
        table: 'employee',
        key: 'id',
        from: { row: 'employee_id' },
        columns: ['contact_id', 'actor_ref', 'first_name', 'last_name', 'archived'],
        deps: [contactVia({ row: 'contact_id' })],
      },
      taxCodeVia({ child: 'expense_line', column: 'tax_code' }),
    ],
    figures: {
      amount: { column: 'amount_minor', from: 'children', basis: 'amount' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  // D240 (sp-pay-advance): an advance pays the person's contact as it stands at approval; a contact changed
  // since makes the approval refuse vorschlag_stale.
  employee: {
    table: 'employee',
    columns: ['contact_id', 'actor_ref', 'first_name', 'last_name', 'archived'],
    deps: [contactVia({ row: 'contact_id' })],
  },
  delivery_note: {
    table: 'delivery_note',
    columns: ['sales_order_id', 'location_id'],
    children: [{ table: 'dn_line', fk: 'delivery_note_id', columns: ['so_line_id', 'qty'], order: 'so_line_id' }],
    // The order the note ships against (its lines, items and customer, whose address the note prints).
    deps: [
      WORKSPACE_IDENTITY,
      {
        table: 'sales_order',
        key: 'id',
        from: { row: 'sales_order_id' },
        columns: ['id', 'contact_id', 'currency', 'status'],
        deps: [
          contactVia({ row: 'contact_id' }),
          {
            table: 'so_line',
            key: 'sales_order_id',
            from: { row: 'id' },
            columns: ['item_id', 'description', 'qty', 'unit_price_rappen', 'tax_code', 'delivered_qty', 'sort'],
            deps: [itemVia({ row: 'item_id' })],
          },
        ],
      },
    ],
    figures: { number: 'number', countLines: true },
  },
  /**
   * D235 W2 (US-D03.30): the order as `sales_order_send` consumes it: what the Auftragsbestätigung says (the header,
   * the lines, their prices and codes) and who receives it (the contact's email, read live at the send). An edit of
   * the order or of the customer's address after the agent proposed the send makes the approval stale.
   */
  sales_order: {
    table: 'sales_order',
    columns: ['contact_id', 'currency', 'status', 'order_date', 'expected_on', 'customer_reference', 'delivery_address', 'intro', 'outro'],
    children: [{ table: 'so_line', fk: 'sales_order_id', columns: ['item_id', 'description', 'qty', 'unit_price_rappen', 'tax_code', 'delivered_qty', 'sort'], order: 'sort' }],
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'contact_id' }), itemVia({ child: 'so_line', column: 'item_id' }), taxCodeVia({ child: 'so_line', column: 'tax_code' })],
    figures: { number: 'number', contact: { row: 'contact_id' }, currency: { column: 'currency', from: 'row' }, countLines: true },
  },
  sign_request: {
    table: 'sign_request',
    columns: ['file_id', 'signer_contact_id', 'signature_level', 'message', 'expires_at'],
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'signer_contact_id' })],
    figures: { contact: { row: 'signer_contact_id' } },
  },
  ebill_delivery: {
    table: 'ebill_deliveries',
    columns: ['document_id', 'artifact_document_id', 'format', 'bc_function', 'pdfa_profile', 'ebill_addressed', 'payload_byte_length'],
    deps: [WORKSPACE_IDENTITY],
    figures: {},
  },
  portal_grant: {
    table: 'portal_grant',
    columns: ['contact_id', 'kind', 'scopes', 'expires_at'],
    // The send mails the link to the contact's email, from the workspace.
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'contact_id' })],
    figures: { contact: { row: 'contact_id' } },
  },
  automation_rule: {
    table: 'automation_rule',
    columns: ['name', 'trigger_event', 'condition', 'action_tool', 'action_input', 'archived'],
    figures: {},
  },
  stocktake: {
    table: 'stocktake_session',
    columns: ['location_id', 'frozen_at'],
    children: [{ table: 'stocktake_line', fk: 'session_id', columns: ['item_id', 'location_id', 'book_qty', 'counted_qty'], order: 'item_id' }],
    deps: [itemVia({ child: 'stocktake_line', column: 'item_id' })],
    figures: { countLines: true },
  },
  cycle_count: {
    table: 'cycle_count_session',
    columns: ['type', 'warehouse_id', 'freeze_at', 'blind_count', 'selection_hash', 'variance_qty_threshold', 'variance_pct_threshold'],
    // A line's review `status` is left out: approving lines is itself governed, and approving them
    // must not make the pending commit of the same session stale.
    children: [
      {
        table: 'cycle_count_line',
        fk: 'session_id',
        columns: ['item_id', 'location_id', 'lot_id', 'serial_id', 'book_qty', 'counted_qty'],
        order: 'item_id',
      },
    ],
    deps: [itemVia({ child: 'cycle_count_line', column: 'item_id' })],
    figures: { countLines: true },
  },
  inventory_valuation_run: {
    table: 'inventory_valuation_run',
    columns: ['as_of', 'period', 'method', 'total_value_rappen', 'delta_rappen', 'line_count', 'filters_json', 'ledger_fingerprint', 'is_opening'],
    children: [
      {
        table: 'inventory_valuation_line',
        fk: 'run_id',
        columns: ['item_id', 'location_id', 'lot_id', 'serial_id', 'qty', 'unit_cost_rappen', 'value_rappen', 'control_account_id', 'market_value_rappen', 'is_market_write_down'],
        order: 'item_id',
      },
    ],
    figures: { amount: { column: 'delta_rappen', from: 'row', basis: 'amount' }, currency: { fixed: 'CHF' }, countLines: true },
  },
  landed_cost_voucher: {
    table: 'landed_cost_voucher',
    columns: ['currency', 'fx_rate', 'total_cost_minor', 'allocation_method', 'source_bill_ids', 'inventory_account_id', 'clearing_account_id', 'variance_account_id', 'variance_policy', 'effective_date', 'is_estimated'],
    children: [
      { table: 'landed_cost_line', fk: 'voucher_id', columns: ['component_type', 'description', 'amount_minor', 'amount_base_minor', 'vendor_id', 'tax_code_id'], order: 'created_at' },
      {
        table: 'landed_cost_target',
        fk: 'voucher_id',
        columns: ['goods_receipt_line_id', 'item_id', 'location_id', 'base_qty', 'base_value_minor', 'weight_milli', 'volume_milli'],
        order: 'goods_receipt_line_id',
      },
    ],
    deps: [itemVia({ child: 'landed_cost_target', column: 'item_id' })],
    figures: {
      number: 'number',
      amount: { column: 'total_cost_minor', from: 'row', basis: 'amount' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  time_entry: {
    table: 'time_entry',
    // D239: the billable split, the activity and the travel figures move what an approved hour bills, so they are content.
    columns: ['user_id', 'project_id', 'phase_id', 'started_at', 'ended_at', 'minutes', 'billable', 'notes', 'rate_minor', 'rate_currency', 'billable_minutes', 'item_id', 'rate_unit', 'travel_minutes', 'travel_km', 'travel_cost_minor'],
    figures: {},
  },
  requisition: {
    table: 'requisition',
    columns: ['requester_id', 'needed_by', 'urgency', 'cost_center_id', 'project_id', 'description', 'currency', 'total_estimated_rappen'],
    children: [
      {
        table: 'requisition_line',
        fk: 'requisition_id',
        // D236 (slice REQVAT): the line's VAT code, which requisition_convert_to_po carries to the ordered line.
        columns: ['line_no', 'item_id', 'description', 'qty_milli', 'uom', 'estimated_unit_cost_rappen', 'estimated_total_rappen', 'preferred_supplier_id', 'tax_code'],
        order: 'line_no',
      },
    ],
    deps: [
      itemVia({ child: 'requisition_line', column: 'item_id' }),
      contactVia({ child: 'requisition_line', column: 'preferred_supplier_id' }),
      { table: 'requisition_approval_task', key: 'requisition_id', from: { row: 'id' }, columns: ['required_capability', 'status', 'step_no', 'decided_by'] },
    ],
    figures: {
      number: 'number',
      amount: { column: 'total_estimated_rappen', from: 'row', basis: 'net' },
      currency: { column: 'currency', from: 'row' },
      countLines: true,
    },
  },
  po_amendment: {
    table: 'po_amendment',
    columns: ['po_id', 'from_version_id', 'reason', 'committed_value_delta_rappen'],
    children: [
      {
        table: 'po_amendment_line',
        fk: 'amendment_id',
        // D236 (ek-line-decimal, e15): the thousandths quantity and the micro price the apply writes.
        columns: ['op', 'po_line_id', 'item_id', 'after_qty', 'after_unit_price_rappen', 'after_description', 'tax_code', 'sort', 'after_qty_milli', 'after_unit_price_micro'],
        order: 'sort',
      },
    ],
    deps: [PO_AS_DEP({ row: 'po_id' })],
    figures: { amount: { column: 'committed_value_delta_rappen', from: 'row', basis: 'amount' }, currency: { fixed: 'CHF' }, countLines: true },
  },
  asset: {
    table: 'asset',
    // The master the posting reads its accounts from; the amounts are in the verb's own input. B-1
    // (column census): an acquisition or opening balance seats the draft's residual value unless its
    // input overrides it, and asset_update changes it freely while the asset is a draft.
    columns: ['number', 'name', 'category_id', 'useful_life_months', 'depreciation_method', 'declining_rate_bp', 'gl_asset_account_id', 'gl_accum_depr_account_id', 'gl_depr_expense_account_id', 'residual_value_rappen'],
    figures: { number: 'number' },
  },
  /** N-d: a stock act that omits its unit cost reads the item's cost (and tracking) live. */
  item: {
    table: 'item',
    columns: ITEM_COLUMNS,
    figures: {},
  },
  /** D00 S6: an item named by its Artikelnummer (items_upsert); an absent row digests as null, so a create made
   *  after the draft turns it stale. */
  item_by_sku: {
    table: 'item',
    idColumn: 'item_sku',
    columns: ['id', ...ITEM_COLUMNS],
    figures: {},
  },
  /** D00 S6: a price list's scope and its dated rows, which price resolution reads. */
  price_list: {
    table: 'price_list',
    columns: ['name', 'contact_id', 'segment'],
    children: [{ table: 'price_list_item', fk: 'price_list_id', columns: ['item_id', 'price_minor', 'currency', 'valid_from'], order: 'valid_from' }],
    figures: {},
  },
  /** D00 S6: a stored import preview (its rows and the matched items' digest) that items_import_commit applies. */
  item_import_preview: {
    table: 'item_import_preview',
    columns: ['rows_json', 'matched_digest', 'expires_at'],
    figures: {},
  },
  /** An adjustment's reason code: its category and whether it needs a note. */
  inventory_reason_code: {
    table: 'inventory_reason_code',
    columns: ['code', 'name', 'category', 'requires_note', 'default_for_stocktake', 'is_active', 'archived_at'],
    figures: {},
  },
  /** Critic round 3 (N1): the workspace's printed identity, for an act with no record of its own. */
  workspace_identity: {
    table: 'workspace',
    self: true,
    columns: WORKSPACE_IDENTITY_COLUMNS,
    figures: {},
  },
  /** A contact a payload names directly (a vendor an expense is booked against). */
  contact: {
    table: 'contact',
    columns: CONTACT_COLUMNS,
    // D163: an expense recorded without a due date falls due after the vendor's terms, else this.
    deps: [WORKSPACE_TERMS],
    figures: { contact: { row: 'id' } },
  },
  /** R2-B2: a tax code a payload names: every validity version of it. */
  tax_code: {
    table: 'tax_code',
    idColumn: 'code',
    many: true,
    columns: TAX_CODE_COLUMNS,
    figures: {},
  },
  /** Every tax code of the workspace, for an act that reads the whole set (the MWST settlement). */
  tax_codes_all: {
    table: 'tax_code',
    idColumn: 'workspace_id',
    many: true,
    columns: TAX_CODE_COLUMNS,
    figures: {},
  },
  /**
   * D185 (security review): every settlement booking template of the workspace. `import_settlement` names
   * no template (the file's `source` picks it) and books by the stored one, which `set_settlement_template`
   * replaces IN PLACE under the same id: the content is pinned, so a template saved after the agent's
   * proposal makes the approval refuse `vorschlag_stale` instead of booking by rules the person never saw.
   */
  settlement_templates_all: {
    table: 'settlement_template',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'template_json'],
    figures: {},
  },
  /**
   * D198: every settlement source of the workspace. `pull_settlement` names a source by system and
   * processor and fetches from the stored address: a source saved after the agent's proposal (another
   * address, another from-date) makes the approval refuse `vorschlag_stale`.
   */
  settlement_sources_all: {
    table: 'settlement_source',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'base_url', 'feed_path', 'from_date', 'token_ref'],
    figures: {},
  },
  /**
   * D198 re-cut (Governance): the workspace's `settlement.*` setting rows. The import and the pull read
   * `settlement.test_events`, `settlement.test_fees` and the pull overlap live; a person switching one after
   * an agent drafted the act makes the approval refuse `vorschlag_stale`. An absent row is the default and
   * pins as empty.
   */
  settlement_settings_all: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    where: { sql: "key LIKE 'settlement.%'", params: [] },
    figures: {},
  },
  /**
   * D198 re-cut (Governance, paper critic r5 L10): a person's test answer widens or narrows what the import
   * books (a `not_test` books what was skipped, a `reopen_test` skips it again), so the track is pinned: an
   * answer written after the agent's proposal refuses the approval `vorschlag_stale`.
   */
  settlement_test_resolutions_all: {
    table: 'settlement_test_resolution',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'resolution', 'key_values_json'],
    figures: {},
  },
  /**
   * D198, the owner's answer of 12.11.2026: a person's override (`handled_outside`) stops the import booking
   * the event and its withdrawal lets it book again, so the track is pinned like the test track: an override
   * written after the agent's proposal refuses the approval `vorschlag_stale`.
   */
  settlement_event_overrides_all: {
    table: 'settlement_event_override',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'resolution'],
    figures: {},
  },
  /**
   * A42: the Umsatz review's answers (`ignored` keeps an event off the import, `included` withdraws it), pinned
   * like the override: an answer written after an agent drafted an import or a pull refuses the approval
   * `vorschlag_stale`.
   */
  settlement_event_inclusions_all: {
    table: 'settlement_event_inclusion',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'source_system', 'source_processor', 'event_id', 'state'],
    figures: {},
  },
  /** Every time row of the workspace: a period lock seals whichever rows the period holds then. */
  time_entries_all: {
    table: 'time_entry',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', 'user_id', 'project_id', 'phase_id', 'started_at', 'ended_at', 'minutes', 'billable', 'notes', 'rate_minor', 'rate_currency', 'status', 'billable_minutes', 'item_id', 'rate_unit', 'travel_minutes', 'travel_km', 'travel_cost_minor'],
    figures: {},
  },
  /** Every item of the workspace: a valuation run values the stock at the items' costs. */
  items_all: {
    table: 'item',
    idColumn: 'workspace_id',
    many: true,
    columns: ['id', ...ITEM_COLUMNS],
    figures: {},
  },
  /** A recorded payment (frozen) and its counterparty, whose name and address a remittance prints. */
  payment: {
    table: 'payment',
    columns: ['direction', 'date', 'amount_minor', 'currency', 'counterparty_kind', 'counterparty_id', 'status'],
    deps: [WORKSPACE_IDENTITY, contactVia({ row: 'counterparty_id' })],
    figures: {
      contact: { row: 'counterparty_id' },
      amount: { column: 'amount_minor', from: 'row', basis: 'amount' },
      currency: { column: 'currency', from: 'row' },
    },
  },
  /**
   * N-b: a migration step as its commit consumes it, for EVERY data class: the step, its staged rows,
   * the plan's maps and scope, its source files and control totals. The G11 check hash is a function
   * of exactly these, so pinning them pins the check for a master-data class as for a money-path one.
   */
  migration_step: {
    table: 'migration_step',
    columns: ['plan_id', 'data_class', 'depth', 'counts', 'conflict_resolutions'],
    children: [{ table: 'migration_step_row', fk: 'step_id', columns: ['source_row_ref', 'outcome', 'target_kind', 'target_id', 'reason'], order: 'source_row_ref' }],
    deps: [
      { table: 'migration_plan', key: 'id', from: { row: 'plan_id' }, columns: ['source_adapter', 'locale_pack', 'data_class', 'source_system', 'cutover_date'] },
      { table: 'migration_map', key: 'plan_id', from: { row: 'plan_id' }, columns: ['kind', 'entries', 'rule_default'] },
      { table: 'migration_source_file', key: 'plan_id', from: { row: 'plan_id' }, columns: ['file_id', 'adapter', 'sha256', 'as_at', 'superseded_by_file_id', 'data_classes'] },
      { table: 'migration_control_total', key: 'plan_id', from: { row: 'plan_id' }, columns: ['step_id', 'kind', 'scope', 'declared_minor', 'status', 'waiver_reason'] },
    ],
    figures: {},
  },
  /**
   * D172: one workspace setting as a change consumes it: the override row in force under the key (none
   * while the default applies). A person who changes the setting after the agent proposed a change makes
   * the approval refuse `vorschlag_stale`, so an approval never overwrites a value the person did not see.
   */
  /**
   * D175: the Buchungsregel a `book_bank_line` rule target names: its recipe, text, Durchlaufkonto and
   * supersession as they stood when the booking was proposed, with the rest leg's tax code. (The codes of
   * the other legs live inside `legs_json`, which the digest covers by value.)
   */
  bank_standard: {
    table: 'bank_standard',
    // D176: the scope, the outcome (an ignore rule's reason and note) and the follow-up too: a Vorlage a
    // `post_entry { template }` names is pinned exactly as a bank rule a `book_bank_line` names.
    columns: [
      'counterparty_key',
      'direction',
      'account_id',
      'tax_code',
      'label',
      'match_text',
      'legs_json',
      'via_account_id',
      'superseded_at',
      'scope',
      'outcome',
      'ignore_reason',
      'ignore_note',
      'follow_up_standard_id',
    ],
    // Critic D175-C2 (D162): what the rule books with is read LIVE at approval, so it is pinned: every
    // leg's MWST code (the rest leg's on the row, the asked legs' inside the recipe) and the accounts the
    // entry moves (every leg's and the Durchlaufkonto).
    deps: [
      { table: 'tax_code', key: 'code', from: { row: 'tax_code' }, columns: TAX_CODE_COLUMNS },
      { table: 'tax_code', key: 'code', from: { json: 'legs_json', field: 'taxCode' }, columns: TAX_CODE_COLUMNS },
      { table: 'account', key: 'id', from: { json: 'legs_json', field: 'accountId' }, columns: RULE_ACCOUNT_COLUMNS },
      { table: 'account', key: 'id', from: { row: 'via_account_id' }, columns: RULE_ACCOUNT_COLUMNS },
    ],
    figures: {},
  },
  workspace_setting: {
    table: 'workspace_setting',
    idColumn: 'key',
    many: true,
    columns: ['value_json'],
    figures: {},
  },
  /**
   * D252 item 1, narrowed by D252 critic F3: the bank accounts that can name the account an invoice is paid into
   * (`resolveCreditorAccount`), for the invoice's currency (`paymentBankAccounts`). Adding, archiving or re-pointing one
   * of them after the proposal can move or drop the payment part, so the approval asks again; an account no
   * resolution of this invoice can reach (another currency, a CHF account no mapping names) is not read. The name and
   * the ledger link are on no bill and stay out.
   */
  payment_bank_accounts_document: {
    table: 'bank_account',
    many: true,
    columns: ['id', 'iban', 'is_qr_iban', 'currency', 'archived'],
    derive: (ctx, id) => paymentBankAccounts(ctx, documentCurrencies(ctx, id)),
    figures: {},
  },
  /** D252 critic F3: the same, for the currencies of a reminder run's items (the issue, the send and the re-issue). */
  payment_bank_accounts_run: {
    table: 'bank_account',
    many: true,
    columns: ['id', 'iban', 'is_qr_iban', 'currency', 'archived'],
    derive: (ctx, id) => paymentBankAccounts(ctx, runCurrencies(ctx, id)),
    figures: {},
  },
  /**
   * D252 item 1: the `invoices.*` account keys, the values in force. An issue resolves the account from the
   * mapping and the D250 fallback and refuses or allows a bill without a payment part.
   */
  invoice_account_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: INVOICE_ACCOUNT_SETTING_KEYS,
    figures: {},
  },
  /**
   * D252 item 1: the account keys a reminder run is issued under: the payment account keys (the reminder resolves its
   * account as an invoice does), `dunning.frozen_null_account`, and the two D251 modes the issue stores on each item.
   * D255 round 2 (critic F1): pinned with every reminder send too, which digests the account the issue freezes as
   * computed under the modes (`dunningItemsAsIntent`). The send-only record without the modes is gone.
   */
  reminder_issue_account_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: REMINDER_ISSUE_ACCOUNT_SETTING_KEYS,
    figures: {},
  },
  /** D252 critic F3: the account keys a D174 re-issue resolves a frozen D251 account again by (`reissueReminderAccounts`). */
  payment_account_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: PAYMENT_ACCOUNT_SETTING_KEYS,
    figures: {},
  },
  /**
   * D252 after D251: `dunning.refreeze`, the value in force, read by a fee reversal (and by a send's lazy re-freeze
   * of a legacy raw Storno) to decide whether the unsent letters are re-issued, with new party details and account.
   */
  dunning_refreeze_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: [REISSUE_SETTING_KEYS[0]],
    figures: {},
  },
  /**
   * D252 after D251: `dunning.letter_date`, the value in force, the date a re-issued letter prints and the date its
   * account is resolved for. Its own record beside `dunning_refreeze_setting`, so a per-call `letterDate` override
   * drops this one only (`unless`).
   */
  dunning_letter_date_setting: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: [REISSUE_SETTING_KEYS[1]],
    figures: {},
  },
  /** D252 after D251: the interest keys in force, read once by an issue to restate the frozen Verzugszins note. */
  dunning_interest_settings: {
    table: 'workspace_setting',
    idColumn: 'workspace_id',
    many: true,
    columns: ['key', 'value_json'],
    settings: INTEREST_SETTING_KEYS,
    figures: {},
  },
  /**
   * D252 after D251: where each item's Verzugszins note starts, as `issue_dunning_run` computes it before it freezes
   * it (`interestStartsOf`): from the invoice's first reminder (its letter date, `sent_at` and frozen deadline) under
   * the interest keys. Only a note that runs is digested, so a run without one carries no such part.
   */
  dunning_interest_start: {
    table: 'dunning_item',
    idColumn: 'run_id',
    many: true,
    columns: ['document_id', 'debtor_id', 'level', 'due_date', 'deadline_days', 'sent_at'],
    derive: (ctx, id) => interestStartsOf(ctx, id),
    figures: {},
  },
  /**
   * D255 item 3 (the owner, 27.11.2026): the default document template an issue freezes onto the document it issues
   * (`freezeRenderedTemplate`, G05), its content as the snapshot takes it (the footer, which often carries the bank
   * details, the language rule and the line columns). An edit (`update_document_template`), another default
   * (`set_default_document_template`) or an archive after the proposal makes the approval ask again; a rename is on no
   * document and stays out. Read for a document of a kind the issue freezes a template for. §H-TENANT on the reads.
   */
  issue_template_document: {
    table: 'document_template',
    many: true,
    columns: ['id', 'document_kind', 'is_default', 'archived', 'footer_i18n', 'language_mode', 'fixed_locale', 'line_item_columns'],
    derive: (ctx, id) => issueTemplateOfDocument(ctx, id),
    figures: {},
  },
  /** D255 item 3: the same for a reminder run, whose issue freezes the default `dunning_run` template. */
  issue_template_dunning_run: {
    table: 'document_template',
    many: true,
    columns: ['id', 'document_kind', 'is_default', 'archived', 'footer_i18n', 'language_mode', 'fixed_locale', 'line_item_columns'],
    derive: (ctx, id) => issueTemplateOfRun(ctx, id),
    figures: {},
  },
  /**
   * D255 round 2 (critic F1): the template a reminder SEND's letter renders, as the letter will carry it
   * (`letterTemplateOfRun`): on a proposed run the snapshot the issue will freeze from the default `dunning_run`
   * template, on an issued run the snapshot it froze. So a send drafted with its issue survives the issue, an edit of
   * the default before the issue (made and undone, too) makes it ask again, and a later edit never touches the send of
   * an issued run, whose letter renders the frozen snapshot. Reads `document_template` (the default) and `dunning_run`
   * (`status`, `rendered_template_id`, `rendered_template_snapshot`).
   */
  letter_template_dunning_run: {
    table: 'document_template',
    many: true,
    columns: ['id', 'document_kind', 'is_default', 'archived', 'footer_i18n', 'language_mode', 'fixed_locale', 'line_item_columns'],
    derive: (ctx, id) => letterTemplateOfRun(ctx, id),
    figures: {},
  },
  /**
   * D255 item 2 (the owner, 27.11.2026): whether each letter of the run has left, as `dunning_fee_reverse` judges it.
   * The reversal re-issues without the fee only a letter nothing of which has left (no `sent_at`, no `dispatching`
   * marker: `refreezeUnsentWithoutFee`), and a letter that left keeps demanding the fee the reversal takes out of the
   * books. So a letter sent, or a send on the wire, after the proposal makes the approval ask again. Digested as one
   * state per item (`sent`, `dispatching` or none): a send that reached no one (no email, a refused transport) leaves
   * it unsent and the proposal valid, and a letter sent before the proposal stays `sent` at both ends.
   */
  dunning_letters_left: {
    table: 'dunning_item',
    idColumn: 'run_id',
    many: true,
    columns: ['id', 'debtor_id', 'sent_at', 'send_error'],
    derive: (ctx, id) => lettersLeftOf(ctx, id),
    figures: {},
  },
  /**
   * N00: one house note as a change or an archive consumes it. A person who edits or archives the note
   * after the agent proposed a change makes the approval refuse `vorschlag_stale`, so an approval never
   * overwrites a text the person did not see.
   */
  hausbuch_note: {
    table: 'hausbuch_note',
    columns: ['scope_kind', 'scope_ref', 'scope_label', 'text', 'status'],
    figures: {},
  },
  /**
   * D243 R06: one Kasse as a change, an archive or a transfer consumes it. A person who renames, archives or
   * re-floats the Kasse after the agent proposed the act makes the approval refuse `vorschlag_stale`.
   */
  cash_register: {
    table: 'cash_register',
    columns: ['name', 'kind', 'currency', 'ledger_account_id', 'cost_center_id', 'float_minor', 'is_default', 'archived'],
    figures: {},
  },
} as const satisfies Record<string, RecordSpec>;

export type PinRecordKind = keyof typeof PIN_RECORDS;

/**
 * One input field of a pinned verb and the record kind it names. `field` is a path into the input:
 * `invoiceId`, `entryIds` (an array), or `target.legs[].taxCode` (every element of a nested array).
 * `workspace: true` pins a workspace-level record with no input field at all.
 */
export interface PinField {
  readonly field?: string;
  readonly workspace?: true;
  readonly record: PinRecordKind;
  /** Pin only when the payload does NOT carry this field (it then states the value itself). */
  readonly unless?: string;
  /**
   * D252: pin a `workspace` record only when the payload carries this field, the record it rides with (the run a
   * reminder's bank accounts belong to), so an input that names no record still carries no pin at all.
   */
  readonly alongside?: string;
  /**
   * D252: pin this field only when the act will read the record, judged on the payload and the book as they stand.
   * Read-only and tenant-scoped like every pin read. A record whose `when` flips between the proposal and the
   * approval changes the digest, so the approval asks again (the safe direction).
   */
  readonly when?: (ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>) => boolean;
}

/**
 * D252 critic F3 (an unrelated bank account staled every invoice and reminder proposal): the bank accounts
 * that can decide the account a bill in one of `currencies` is paid into, by the two ways the resolvers reach an
 * account (`../sales/accountMapping.ts`):
 *  - the account `invoices.bank_account_by_currency` names for one of the currencies (an explicit choice, judged by its
 *    every column: `chosenAccountProblem`), whatever its own currency;
 *  - every account held in one of the currencies that is not CHF but a payment part can carry (EUR): D250's fallback
 *    takes the ONE active account in the bill's currency, and only for a non-CHF bill (`currencyAccountFor`: a QR-IBAN
 *    carries CHF), so a CHF account the mapping does not name never decides a bill.
 * The fallback's other conditions (a QR-IBAN profile, a date from the v2.4 cutover, the key on `use`) are not judged
 * here: an account they leave unread is still pinned, which over-pins only. The mapping value is pinned with the keys,
 * so a change of the set read here never passes unseen. Rows in a stable order; §H-TENANT on the read.
 */
function paymentBankAccounts(ctx: WorkspaceContext, currencies: readonly string[]): Row[] {
  const wanted = [...new Set(currencies)].sort();
  const mapping = parseAccountMapping(getSetting(ctx, ACCOUNT_MAPPING_KEY));
  const named = mapping instanceof Map ? wanted.map((c) => mapping.get(c)).filter((id): id is string => id !== undefined) : [];
  const held = wanted.filter((c) => c !== 'CHF' && PAYMENT_PART_CURRENCIES.includes(c));
  if (named.length === 0 && held.length === 0) return [];
  const where = [
    ...(held.length > 0 ? [`currency IN (${held.map(() => '?').join(', ')})`] : []),
    ...(named.length > 0 ? [`id IN (${named.map(() => '?').join(', ')})`] : []),
  ].join(' OR ');
  return (
    ctx.store.db
      .prepare(`SELECT id, iban, is_qr_iban, currency, archived FROM bank_account WHERE workspace_id = ? AND (${where})`)
      .all(ctx.workspaceId, ...held, ...named) as Row[]
  ).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
}

/** The currency of one document (none when it is not this workspace's). */
function documentCurrencies(ctx: WorkspaceContext, documentId: string): string[] {
  const row = ctx.store.db.prepare('SELECT currency FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | { currency: string }
    | undefined;
  return row === undefined ? [] : [row.currency];
}

/** The currencies of a run's items. */
function runCurrencies(ctx: WorkspaceContext, runId: string): string[] {
  return (
    ctx.store.db.prepare('SELECT DISTINCT currency FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(ctx.workspaceId, runId) as {
      currency: string;
    }[]
  ).map((r) => r.currency);
}

/**
 * D252 critic F3: a D174 re-issue resolves an item's account again only where the issue froze a D251 value on it
 * (`reissueReminderAccounts` returns at once for a run with none), so the bank accounts and the payment account keys
 * are pinned with a fee reversal only for such a run. Only the issue and the re-issue write the column, and a re-issue
 * also drops the demand the run record digests, so this cannot flip between a proposal and its approval unseen.
 */
function runHoldsReminderAccount(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const runId = payload.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  return (
    ctx.store.db.prepare('SELECT 1 FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND reminder_account IS NOT NULL LIMIT 1').get(ctx.workspaceId, runId) !==
    undefined
  );
}

/**
 * D252: an issued invoice with no frozen snapshot (`legacy_live`: issued before S1a, or migrated), whose send renders
 * its payment part live. A draft is not one (it gains its snapshot at issue and a send of a draft refuses), so an
 * issue approved between a send's proposal and its approval leaves the send's pin as it was. §H-TENANT: both reads
 * are inside the workspace.
 */
function isLegacyLiveInvoice(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const id = payload.invoiceId;
  if (typeof id !== 'string' || id.length === 0) return false;
  const doc = ctx.store.db.prepare("SELECT status FROM document WHERE workspace_id = ? AND id = ? AND type = 'invoice'").get(ctx.workspaceId, id) as
    | { status: string }
    | undefined;
  if (doc === undefined || doc.status === 'draft') return false;
  return ctx.store.db.prepare('SELECT 1 FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').get(ctx.workspaceId, id) === undefined;
}

/**
 * D252 after D251: a send re-issues unsent letters itself only for a fee a raw Storno reversed before D169
 * (`sendDunningRun`'s lazy `refreezeUnsentWithoutFee`, which reads `dunning.refreeze` and `dunning.letter_date` in
 * force). True when the run's fee chain is odd (the fee is gone: `feeReversalOf`), no `dunning_fee_reverse` recorded
 * it (its `fee_reverse` audit row: `reversedByVerb`), and an unsent item still demands a fee (the re-freeze is a
 * no-op once done). The first two are the send's own functions (`../dunning/feeChain.ts`, D252 critic F5); the last
 * over-approximates the re-freeze's candidates (it ignores a group on the wire), which over-pins only. §H-TENANT on
 * every read.
 */
function sendReissuesLegacyStorno(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const runId = payload.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  const db = ctx.store.db;
  const run = db.prepare('SELECT fee_entry_id FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId) as
    | { fee_entry_id: string | null }
    | undefined;
  // `sendDunningRun`'s own condition, through the same functions.
  if (run === undefined || feeReversalOf(ctx, run) === null || reversedByVerb(ctx, runId)) return false;
  return db.prepare('SELECT 1 FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND demanded_fee_minor > 0 AND sent_at IS NULL LIMIT 1').get(ctx.workspaceId, runId) !== undefined;
}

/**
 * D252 after D251: where each item of a PROPOSED run starts its Verzugszins note when `issue_dunning_run` restates it
 * (D233, US-A15.9), as `{ documentId, interestFrom }` for every item whose note runs, in document order. Computed by
 * the issue's own functions (`interestInputs` and `noteFor`, `../dunning/interest.ts`, D252 critic F5) at the run's
 * letter date: the levels and interest keys in force, the invoice's first reminder (the earliest level-1 item of an
 * issued or sent run; under `dunning.interest_first_reminder = sent` a sent one only), its letter date (the run date,
 * or the day a re-issue re-dated it), its dispatch day and its frozen deadline. The start does not depend on the
 * principal, so it is computed on none. A start that leaves no day before the run date is no note, so a change that
 * moves no note's start leaves this list, and the pin, alone. An issued run's note is frozen, so it has none.
 * §H-TENANT on every read.
 */
export function interestStartsOf(ctx: WorkspaceContext, runId: string): { documentId: string; interestFrom: string }[] {
  const db = ctx.store.db;
  const run = db.prepare('SELECT run_date, status FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId) as
    | { run_date: string; status: string }
    | undefined;
  if (run === undefined || run.status !== 'proposed') return [];
  const items = db
    .prepare('SELECT document_id, level, due_date FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY document_id, id')
    .all(ctx.workspaceId, runId) as { document_id: string; level: number; due_date: string | null }[];
  const levels = dunningLevelsOf(ctx);
  const noted = items.filter((i) => levels[i.level - 1]?.showInterest === true);
  if (noted.length === 0) return [];
  const interest = interestInputs(ctx, levels);
  const out: { documentId: string; interestFrom: string }[] = [];
  for (const item of noted) {
    const cfg = levels[item.level - 1]!;
    const { interestFrom } = noteFor(ctx, interest, cfg, item.document_id, item.due_date, run.run_date, 0);
    if (interestFrom !== null) out.push({ documentId: item.document_id, interestFrom });
  }
  return out;
}

/** The document kinds an issue freezes a template for (`transitionDocument`, G05). */
const TEMPLATE_FROZEN_KINDS: ReadonlySet<string> = new Set(['invoice', 'credit_note', 'quote']);

/**
 * D255 item 3: the default template of `kind` as `freezeRenderedTemplate` selects it (the one default that is not
 * archived), with the columns its snapshot is taken from; empty when the kind has none (the built-in layout).
 */
function defaultTemplateRows(ctx: WorkspaceContext, kind: string): Row[] {
  return (
    ctx.store.db
      .prepare(
        `SELECT id, document_kind, is_default, archived, footer_i18n, language_mode, fixed_locale, line_item_columns FROM document_template
          WHERE workspace_id = ? AND document_kind = ? AND is_default = 1 AND archived = 0`,
      )
      .all(ctx.workspaceId, kind) as Row[]
  ).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
}

/**
 * D255 item 3: the template an issue of this document freezes, by the document's kind (none for a kind G05 freezes
 * nothing for). Not gated on the draft state: the part must read the same before and after the act, so a pin
 * recomputed on the issued document (the D163 intent check) equals the proposal's.
 */
function issueTemplateOfDocument(ctx: WorkspaceContext, documentId: string): Row[] {
  const doc = ctx.store.db.prepare('SELECT type FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | { type: string }
    | undefined;
  if (doc === undefined || !TEMPLATE_FROZEN_KINDS.has(doc.type)) return [];
  return defaultTemplateRows(ctx, doc.type);
}

/** D255 item 3: the template an issue of this run freezes (the default `dunning_run` template), read the same way. */
function issueTemplateOfRun(ctx: WorkspaceContext, runId: string): Row[] {
  const run = ctx.store.db.prepare('SELECT 1 FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId);
  return run === undefined ? [] : defaultTemplateRows(ctx, 'dunning_run');
}

/**
 * D255 round 2 (critic F2): an issue freezes a template only on a run it issues (`issueUnit`, a PROPOSED run); the C8
 * recovery of an issued run books a skipped fee and freezes nothing (`freezeRenderedTemplate` also writes only while
 * `rendered_template_id IS NULL`). So the template is pinned with an issue of a proposed run only. The run's state does
 * not change between an issue's proposal and its approval in the natural flow (only an issue moves it); an issue made
 * meanwhile by someone else flips this and the approval asks again (the safe direction).
 */
function runIsProposed(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): boolean {
  const runId = payload.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  const run = ctx.store.db.prepare('SELECT status FROM dunning_run WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, runId) as
    | { status: string }
    | undefined;
  return run?.status === 'proposed';
}

/** A JSON column read back as its value, or as the text itself when it does not parse (then it equals nothing else). */
function parsedOrRaw(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { unparsed: raw };
  }
}

/**
 * D255 round 2 (critic F1): the template the letters of this run render, as `{ id, snapshot }` (none: the built-in
 * layout). On a PROPOSED run it is what the issue will freeze: the default `dunning_run` template that is not archived,
 * its snapshot taken as `freezeRenderedTemplate` takes it (`snapshotOf` in `../customization/documentTemplates.ts`: the
 * footer by locale, the language rule, the fixed locale, the line columns; not imported, that module pulls the files
 * graph under the pin). On an ISSUED run it is what the issue froze (`rendered_template_id`, `rendered_template_snapshot`),
 * which `resolveRenderTemplate` renders every letter from. A send drafted before the issue therefore compares what the
 * draft saw with what the issue froze, and a template edited (or edited and undone) around the issue makes it ask again.
 * Should the engine's snapshot gain or lose a field, the two shapes differ and the natural pair asks again: a drift
 * fails toward asking, never toward a letter nobody saw. §H-TENANT on every read.
 */
function letterTemplateOfRun(ctx: WorkspaceContext, runId: string): { id: unknown; snapshot: unknown }[] {
  const run = ctx.store.db
    .prepare('SELECT status, rendered_template_id, rendered_template_snapshot FROM dunning_run WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, runId) as { status: string; rendered_template_id: string | null; rendered_template_snapshot: string | null } | undefined;
  if (run === undefined) return [];
  if (run.status === 'proposed') {
    return defaultTemplateRows(ctx, 'dunning_run').map((t) => ({
      id: t.id,
      snapshot: { footerI18n: parsedOrRaw(t.footer_i18n), languageMode: t.language_mode, fixedLocale: t.fixed_locale, lineItemColumns: parsedOrRaw(t.line_item_columns) },
    }));
  }
  if (run.rendered_template_id === null && run.rendered_template_snapshot === null) return [];
  return [{ id: run.rendered_template_id, snapshot: parsedOrRaw(run.rendered_template_snapshot) }];
}

/**
 * D255 item 2: each item of a run with whether its letter left (`sent`), may have left (`dispatching`, the outcome of a
 * transport unknown, which the engine counts as sent) or has not (null), in a stable order. §H-TENANT on the read.
 */
function lettersLeftOf(ctx: WorkspaceContext, runId: string): { id: string; debtorId: string; left: 'sent' | 'dispatching' | null }[] {
  const rows = ctx.store.db
    .prepare('SELECT id, debtor_id, sent_at, send_error FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY debtor_id, id')
    .all(ctx.workspaceId, runId) as { id: string; debtor_id: string; sent_at: string | null; send_error: string | null }[];
  return rows.map((r) => ({ id: r.id, debtorId: r.debtor_id, left: r.sent_at !== null ? 'sent' : r.send_error === 'dispatching' ? 'dispatching' : null }));
}

/** D252 after D251: the re-issue rules, pinned with a send only where the send re-issues (a legacy raw Storno). */
const REISSUE_RULES_ON_SEND: readonly PinField[] = [
  { workspace: true, record: 'dunning_refreeze_setting', alongside: 'runId', when: sendReissuesLegacyStorno },
  { workspace: true, record: 'dunning_letter_date_setting', alongside: 'runId', when: sendReissuesLegacyStorno },
];

/**
 * THE RESOLVER TABLE: verb -> the input fields that name a record the act consumes. The first field
 * is the PRIMARY record, the one whose figures the card shows. A field absent from a given input (an
 * optional `poId`, `templateDocumentId`) is simply not pinned for that call.
 */
export const PIN_FOR_VERB: Readonly<Record<string, readonly PinField[]>> = {
  // Sales documents: the draft, its lines, its contact, its codes and items. D252: an issue resolves the account
  // the bill names from the bank accounts and the `invoices.*` keys (`resolveCreditorAccount`), and freezes it.
  issue_invoice: [
    { field: 'invoiceId', record: 'document' },
    { field: 'invoiceId', record: 'payment_bank_accounts_document' },
    { workspace: true, record: 'invoice_account_settings', alongside: 'invoiceId' },
    // D255 item 3: and the default template the issue freezes, its footer included.
    { field: 'invoiceId', record: 'issue_template_document' },
  ],
  // R2-B1: a send reads the recipient's email and address live, so it pins them with the document. D252: a frozen
  // invoice mails its snapshot and reads no bank account and no account key, so its pin stays as it was. One issued
  // before S1a (`legacy_live`) renders its payment part live: the company IBAN (WORKSPACE_IDENTITY), the mapping,
  // D250's fallback and the bank accounts (D251), pinned only then.
  send_invoice: [
    { field: 'invoiceId', record: 'document' },
    { field: 'invoiceId', record: 'payment_bank_accounts_document', when: isLegacyLiveInvoice },
    { workspace: true, record: 'invoice_account_settings', alongside: 'invoiceId', when: isLegacyLiveInvoice },
  ],
  // D255 item 3: an issue freezes the kind's default template (G05), so its content is pinned with every act that
  // issues a draft: a credit note, a quote sent from its draft, a transition to `issued`.
  issue_credit_note: [
    { field: 'creditNoteId', record: 'document' },
    { field: 'creditNoteId', record: 'issue_template_document' },
  ],
  transition_document: [
    { field: 'documentId', record: 'document' },
    { field: 'documentId', record: 'issue_template_document', when: (_ctx, payload) => payload.to === 'issued' },
  ],
  quotes_send: [
    { field: 'quoteId', record: 'document' },
    { field: 'quoteId', record: 'issue_template_document' },
  ],
  quotes_accept: [{ field: 'quoteId', record: 'document' }],
  portal_quote_accept: [{ field: 'quoteId', record: 'document' }],
  create_recurring_schedule: [{ field: 'templateDocumentId', record: 'document' }],
  ebill_transmit: [{ field: 'deliveryId', record: 'ebill_delivery' }],
  delivery_note_issue: [{ field: 'deliveryNoteId', record: 'delivery_note' }],
  delivery_note_reverse: [{ field: 'deliveryNoteId', record: 'delivery_note' }],
  // D235 W2 (US-D03.30): the Auftragsbestätigung's send reads the order and the recipient's email live.
  sales_order_send: [{ field: 'salesOrderId', record: 'sales_order' }],
  // D235 W4 (US-D03.35): a hold or a release acts on the order the agent saw (its state, lines and customer).
  sales_order_hold: [{ field: 'salesOrderId', record: 'sales_order' }],
  sales_order_release: [{ field: 'salesOrderId', record: 'sales_order' }],
  // D235 W4 (US-D03.29): the notice sends the note the agent saw to its order's customer (pinned with the note).
  delivery_note_notify: [{ field: 'deliveryNoteId', record: 'delivery_note' }],
  // Purchasing (D161): the order after po_upsert, the receipt after goods_receipt_upsert_lines.
  po_send: [{ field: 'poId', record: 'purchase_order' }],
  // D236 slice D: the mail sends the order the agent saw (its lines, texts and supplier) as its PDF.
  po_mail: [{ field: 'poId', record: 'purchase_order' }],
  po_amendment_apply: [{ field: 'amendmentId', record: 'po_amendment' }],
  requisition_approve: [{ field: 'requisitionId', record: 'requisition' }],
  requisition_convert_to_po: [{ field: 'requisitionId', record: 'requisition' }],
  goods_receipt_post: [{ field: 'grId', record: 'goods_receipt' }],
  goods_receipt_accept_lines: [{ field: 'grId', record: 'goods_receipt' }],
  // D236 Einkauf (A55 supplier returns): the send acts on the draft return the agent saw.
  supplier_return_send: [{ field: 'returnId', record: 'supplier_return' }],
  match_bill: [
    { field: 'billId', record: 'vendor_bill' },
    { field: 'poId', record: 'purchase_order' },
  ],
  match_three_way_create: [
    { field: 'billId', record: 'vendor_bill' },
    { field: 'poId', record: 'purchase_order' },
  ],
  match_three_way_override: [
    { field: 'billId', record: 'vendor_bill' },
    { field: 'poId', record: 'purchase_order' },
  ],
  landed_cost_allocate_confirm: [{ field: 'voucherId', record: 'landed_cost_voucher' }],
  // Creditors and payment runs: the bill with its contact and code, the batch with its payees.
  post_vendor_bill: [{ field: 'vendorBillId', record: 'vendor_bill' }],
  generate_pain001: [{ field: 'batchId', record: 'payment_batch' }],
  payment_batch_transmit: [{ field: 'batchId', record: 'payment_batch' }],
  mark_batch_paid: [{ field: 'batchId', record: 'payment_batch' }],
  expense_claim_approve: [{ field: 'claimId', record: 'expense_claim' }],
  expense_claim_reimburse: [{ field: 'claimId', record: 'expense_claim' }],
  expense_claim_approve_many: [{ field: 'claimIds[]', record: 'expense_claim' }],
  expense_advance_pay: [{ field: 'employeeId', record: 'employee' }],
  // D168: the claim is pinned like approve's, so the card shows the figures the reverse mirrors and a
  // claim moved under the Vorschlag (reimbursed, say) voids it; the D165 crash census covers it.
  expense_claim_reverse: [{ field: 'claimId', record: 'expense_claim' }],
  // Dunning: the run, its items (with the party details and accounts they froze), the debtors and the dunning
  // setup. D252 item 1: and the bank accounts and account keys the issue freezes an account from and a send
  // renders a live account from (`dunning.frozen_null_account = current`, D232). D252 critic F3: the accounts in the
  // currencies of the run's items only. (D252 critic F3 kept the D251 modes off a send, which reads the mode each item
  // holds; D255 round 2 puts them back on every send, see `send_dunning_run` below.)
  // D252 after D251: a send of a run whose fee a raw Storno reversed before D169 re-issues the unsent letters
  // itself, under `dunning.refreeze` and `dunning.letter_date` in force, so those are pinned with that send only.
  // An issue reads neither (its letter date is the run's `run_date`, pinned with the run); it restates the interest
  // note from the interest keys in force, so those are pinned with the issue (a recovery issue of a skipped fee
  // reads them not, and over-pins: the safe direction).
  issue_dunning_run: [
    { field: 'runId', record: 'dunning_run' },
    { field: 'runId', record: 'payment_bank_accounts_run' },
    { workspace: true, record: 'reminder_issue_account_settings', alongside: 'runId' },
    // D255 item 3: and the default reminder template the issue freezes, its footer included. D255 round 2 (critic F2):
    // only on a run the issue freezes it for (a proposed one); a C8 recovery of an issued run freezes none.
    { field: 'runId', record: 'issue_template_dunning_run', when: runIsProposed },
    { workspace: true, record: 'dunning_interest_settings', alongside: 'runId' },
    // D252 after D251: and where each note starts, from the invoice's first reminder (pinned only where one runs).
    { field: 'runId', record: 'dunning_interest_start', when: (ctx, payload) => typeof payload.runId === 'string' && interestStartsOf(ctx, payload.runId).length > 0 },
  ],
  // D255 round 2 (critic F1): a send drafted before its issue digests what the issue will fill each item with as the
  // intent (`dunningItemsAsIntent`), which is sound only if the send pins every input the issue fills from. So every
  // send pins the issue's account keys with the D251 modes, the interest keys and the template the letter renders,
  // whatever the run's state: a pin that followed the state would flip at the issue and stale the natural pair. A send
  // of an issued run whose modes or interest keys change after the proposal over-pins (accepted: it only asks again).
  send_dunning_run: [
    { field: 'runId', record: 'dunning_run' },
    { field: 'runId', record: 'payment_bank_accounts_run' },
    { workspace: true, record: 'reminder_issue_account_settings', alongside: 'runId' },
    { workspace: true, record: 'dunning_interest_settings', alongside: 'runId' },
    { field: 'runId', record: 'letter_template_dunning_run' },
    ...REISSUE_RULES_ON_SEND,
  ],
  // D169: the run is pinned like issue's, so the card shows the fee the reverse mirrors; the D165 crash census
  // covers it. The run record does not carry what a send writes (its status and each item's `sent_at` are lifecycle
  // columns), so D255 item 2 pins each letter's state beside it (`dunning_letters_left`): a letter sent, or a send on
  // the wire, after the proposal voids it.
  // D252: the run record carries what a re-issue of an unsent letter rewrites (each item's party snapshot and its
  // frozen account) and the company IBAN and debtors the new snapshot is taken from. The re-issue re-resolves a
  // frozen D251 account from today's bank accounts and the payment account keys, pinned beside it where an item
  // holds one (D252 critic F3: `runHoldsReminderAccount`; a run with none reads neither).
  dunning_fee_reverse: [
    { field: 'runId', record: 'dunning_run' },
    { field: 'runId', record: 'payment_bank_accounts_run', when: runHoldsReminderAccount },
    { workspace: true, record: 'payment_account_settings', alongside: 'runId', when: runHoldsReminderAccount },
    // D252 after D251 (a re-issued letter is a new letter, resolved for the date printed on it): whether the unsent
    // letters are re-issued, and the date they print, the values in force. A per-call override states the value
    // itself, so the key it overrides is not read and not pinned (`unless`); the other stays pinned.
    { workspace: true, record: 'dunning_refreeze_setting', alongside: 'runId', unless: 'refreeze' },
    { workspace: true, record: 'dunning_letter_date_setting', alongside: 'runId', unless: 'letterDate' },
    { field: 'runId', record: 'dunning_letters_left' },
  ],
  // The ledger drafts a capability posts from its own row.
  accrual_post: [{ field: 'accrualId', record: 'accrual' }],
  provision_post: [{ field: 'provisionId', record: 'provision' }],
  inventory_valuation_post: [{ field: 'runId', record: 'inventory_valuation_run' }],
  asset_acquire: [{ field: 'assetId', record: 'asset' }],
  asset_add_capitalisation: [{ field: 'assetId', record: 'asset' }],
  // D191: the optional proceeds document is pinned too, so an invoice cancelled or a payment reversed
  // under the Vorschlag voids it (an absent field is simply not pinned).
  asset_dispose: [
    { field: 'assetId', record: 'asset' },
    { field: 'proceedsInvoiceId', record: 'document' },
    { field: 'proceedsPaymentId', record: 'payment' },
  ],
  asset_opening_balance: [{ field: 'assetId', record: 'asset' }],
  asset_extra_depreciation: [{ field: 'assetId', record: 'asset' }],
  asset_method_change: [{ field: 'assetId', record: 'asset' }],
  asset_split: [{ field: 'assetId', record: 'asset' }],
  // D170: the asset is pinned like its forward acts', so a master moved under the Vorschlag voids it;
  // the D165 crash census covers it (asserted by name).
  asset_transaction_reverse: [{ field: 'assetId', record: 'asset' }],
  // Stock: the counted lines are the content of a commit; a move without a cost reads the item's.
  stock_stocktake_commit: [{ field: 'sessionId', record: 'stocktake' }],
  inventory_stocktake_commit: [{ field: 'sessionId', record: 'cycle_count' }],
  inventory_stocktake_approve_lines: [{ field: 'sessionId', record: 'cycle_count' }],
  stock_move: [{ field: 'itemId', record: 'item', unless: 'unitCostMinor' }],
  inventory_move: [{ field: 'itemId', record: 'item', unless: 'unitCostMinor' }],
  inventory_transfer: [{ field: 'itemId', record: 'item', unless: 'unitCostMinor' }],
  inventory_adjust: [
    { field: 'itemId', record: 'item', unless: 'unitCostMinor' },
    { field: 'reasonCodeId', record: 'inventory_reason_code' },
  ],
  inventory_adjust_batch: [
    { field: 'lines[].itemId', record: 'item' },
    { field: 'lines[].reasonCodeId', record: 'inventory_reason_code' },
  ],
  receipt_record: [{ field: 'poId', record: 'purchase_order' }],
  // D00 S6: the catalog family. A drafted catalog write is pinned to the items and lists it changes.
  create_item: [{ field: 'variantOfId', record: 'item' }],
  update_item: [{ field: 'itemId', record: 'item' }],
  items_upsert: [{ field: 'items[].sku', record: 'item_by_sku' }],
  items_bulk_update: [{ field: 'itemIds', record: 'item' }],
  // D00 S4a: a drafted component change pins the set item; the components' prices and codes are re-read and the
  // Art. 19 test re-run at execution, which refuses when the set no longer carries the code it states.
  item_components_set: [{ field: 'itemId', record: 'item' }],
  items_import_commit: [{ field: 'previewId', record: 'item_import_preview' }],
  price_lists_set_price: [
    { field: 'itemId', record: 'item', unless: 'currency' },
    { field: 'priceListId', record: 'price_list' },
  ],
  price_lists_upsert: [{ field: 'priceListId', record: 'price_list' }],
  // R2-B2: an act that names a tax code posts VAT at that code's rate, read live.
  record_expense: [
    { field: 'vendorId', record: 'contact' },
    { field: 'taxCode', record: 'tax_code' },
  ],
  create_entry_for_txn: [{ field: 'taxCode', record: 'tax_code' }],
  book_bank_line: [
    { field: 'target.legs[].taxCode', record: 'tax_code' },
    // D175: a `rule` target books the Buchungsregel as it stands at approval; pin the rule row (an edit
    // supersedes it, which changes `superseded_at`), so a person who edits the rule after the agent
    // proposed the booking makes the approval refuse `vorschlag_stale`.
    { field: 'target.standardId', record: 'bank_standard' },
    // D178 E3 (A39 §17.9): a contact booking books to the contact as it stands at approval (archived or
    // merged since refuses), and a Spesen booking pays the claims as they stand (a claim rejected,
    // reversed or edited since makes the approval refuse `vorschlag_stale`).
    { field: 'target.contactId', record: 'contact' },
    { field: 'target.claimIds[]', record: 'expense_claim' },
  ],
  // D176 (A39 §15.2, D162): a post from a Vorlage books the recipe as it stands at approval, so the Vorlage
  // is pinned like a bank rule target (every leg's code and account through the recipe deps): an edit or a
  // code change after the agent proposed the post refuses `vorschlag_stale`. A post with typed lines names
  // no record (the field is absent) and pins nothing, exactly as before.
  post_entry: [{ field: 'template.standardId', record: 'bank_standard' }],
  // D176: an ignore that follows a "Nicht buchen" rule names that rule (kept on the decision for its next
  // step); pinned, so a rule edited after the proposal makes the approval refuse rather than record it.
  ignore_bank_line: [{ field: 'standardId', record: 'bank_standard' }],
  // Under `bills.recurring_mode` = post the run books each bill, and the kind and the rate of its code say what is owed.
  run_due_bill_series: [{ workspace: true, record: 'tax_codes_all' }],
  vat_settlement_post: [{ workspace: true, record: 'tax_codes_all' }],
  vat_configure: [{ workspace: true, record: 'tax_codes_all' }],
  // D185 (security review): an import books by the stored template and checks the file's VAT against the
  // codes' rates, both read live at approval; a change to either after the proposal refuses vorschlag_stale.
  import_settlement: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'tax_codes_all' },
    // D198 re-cut (Governance): the settings, the test track and the overrides the import reads; the flags
    // and outcomes are the producer's own facts and stay live.
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
    // Code critic C2: the import reads the source's from-date (the R2 floor), so a from-date moved after the
    // draft refuses the approval `vorschlag_stale`.
    { workspace: true, record: 'settlement_sources_all' },
  ],
  // D198: the pull books by the same template and codes, from the stored source.
  pull_settlement: [
    { workspace: true, record: 'settlement_templates_all' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'settlement_sources_all' },
    { workspace: true, record: 'settlement_settings_all' },
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
  ],
  // A42: an agent's proposed answer for one settlement event. A person's answer (an ignore, an include, a
  // handled_outside) written after the proposal refuses the approval `vorschlag_stale`, so an old proposal never
  // overwrites a newer human answer; the booked check runs again at execution.
  set_settlement_event_ignored: [
    { workspace: true, record: 'settlement_event_inclusions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
  ],
  // D213 P4a (critic HIGH): the template is the whole act, in the payload, but it REPLACES the source's saved template
  // in place. A template a person saved after the proposal refuses the approval `vorschlag_stale` for every approver,
  // so an old proposal never overwrites a newer save.
  set_settlement_template: [{ workspace: true, record: 'settlement_templates_all' }],
  // D213 P4a (critic MEDIUM): an agent's proposed source with a token reference. A person's save after the proposal
  // (another address, another reference) refuses the approval `vorschlag_stale`, so an old proposal never replaces it.
  set_settlement_source: [{ workspace: true, record: 'settlement_sources_all' }],
  // D213 R9: an agent's proposed test-track or handled-outside answer. A person's answer written after the
  // proposal (on either track, or an include or ignore) refuses the approval `vorschlag_stale`, as above.
  resolve_settlement_event: [
    { workspace: true, record: 'settlement_test_resolutions_all' },
    { workspace: true, record: 'settlement_event_overrides_all' },
    { workspace: true, record: 'settlement_event_inclusions_all' },
  ],
  vendor_portal_remittance_create: [{ field: 'paymentId', record: 'payment' }],
  // Critic round 3 (N1): the EBICS initialisation letter the person signs carries the company identity.
  bank_channel_connect: [{ workspace: true, record: 'workspace_identity' }],
  time_approve: [{ field: 'entryIds', record: 'time_entry' }],
  // D239 pj-appr-reopen: lifting an approval acts on the named rows as they stand.
  time_reopen: [{ field: 'entryIds', record: 'time_entry' }],
  // A lock seals the rows the period holds at execution, and time_update is free: pin them all.
  time_lock: [{ workspace: true, record: 'time_entries_all' }],
  // A valuation run values stock at the items' costs, and update_item is free.
  stock_run_valuation: [{ workspace: true, record: 'items_all' }],
  // Outbound: what is sent or opened is the record as it stands, to the contact as it stands.
  sign_requests_send: [{ field: 'signRequestId', record: 'sign_request' }],
  portal_grant_send: [{ field: 'grantId', record: 'portal_grant' }],
  enable_automation_rule: [{ field: 'ruleId', record: 'automation_rule' }],
  // N-b: a commit (and the archive import) of a step, for every data class.
  migration_commit_step: [{ field: 'stepId', record: 'migration_step' }],
  gl_archive_import: [{ field: 'stepId', record: 'migration_step' }],
  // D172: the setting's override row in force when the change was proposed.
  settings_set: [{ field: 'key', record: 'workspace_setting' }],
  settings_reset: [{ field: 'key', record: 'workspace_setting' }],
  // N00: the note a change or an archive names (a new note has no id and pins nothing).
  hausbuch_note_set: [{ field: 'id', record: 'hausbuch_note' }],
  hausbuch_note_archive: [{ field: 'id', record: 'hausbuch_note' }],
  // D243 R06: the Kasse a change, an archive or a return names, and both Kassen of a transfer.
  update_cash_register: [{ field: 'registerId', record: 'cash_register' }],
  archive_cash_register: [{ field: 'registerId', record: 'cash_register' }],
  unarchive_cash_register: [{ field: 'registerId', record: 'cash_register' }],
  transfer_cash: [
    { field: 'fromRegisterId', record: 'cash_register' },
    { field: 'toRegisterId', record: 'cash_register' },
  ],
  // D243 R04: a counter sale, refund, void or receipt mail prints the company (MWSTG Art. 26 Abs. 2) and taxes its
  // lines by the workspace's VAT codes; both are freely changeable, so both are pinned. The Kasse is the
  // R06 record. The sale a refund, void or mail names is append-only (`pos_sale` refuses update and delete).
  pos_sale_post: [
    { field: 'registerId', record: 'cash_register' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'workspace_identity' },
  ],
  pos_refund_post: [
    { field: 'registerId', record: 'cash_register' },
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'workspace_identity' },
  ],
  pos_sale_void: [
    { workspace: true, record: 'tax_codes_all' },
    { workspace: true, record: 'workspace_identity' },
  ],
  pos_receipt_email: [{ workspace: true, record: 'workspace_identity' }],
};

/** The closed set of reasons a governed verb with a record id needs no pin. */
export type NotPinnedReason =
  /** The record is posted, issued, imported or frozen in every state the verb accepts. */
  | 'immutable'
  /** The act removes or blanks the record; nothing of its content is carried into an effect. */
  | 'delete'
  /** The payload the card shows states the whole effect; the ids are anchors whose content is not consumed. */
  | 'payload'
  /** The act flips a lifecycle state and consumes no content of the record. */
  | 'state'
  /** The content the act consumes changes only through verbs that are governed themselves. */
  | 'governed'
  /** The verb carries its own content pin (a check hash) that refuses on a change. */
  | 'pinned'
  /** The act deliberately works on the state at execution time, and says so. */
  | 'live';

export interface NotPinned {
  readonly reason: NotPinnedReason;
  /** What the executing code reads live, and why no FREE verb can change it in a way that matters. */
  readonly why: string;
}

const del = (why: string): NotPinned => ({ reason: 'delete', why });
const imm = (why: string): NotPinned => ({ reason: 'immutable', why });
const pay = (why: string): NotPinned => ({ reason: 'payload', why });
const st = (why: string): NotPinned => ({ reason: 'state', why });
const gov = (why: string): NotPinned => ({ reason: 'governed', why });

/**
 * THE EXCLUSIONS: every governed verb whose input carries a record id and needs no pin. Each reason
 * answers the round-2 question: what does the executing code read live that a FREE verb can change?
 * The structural test re-asks it on every run from the SQL the approval actually executes.
 */
export const NOT_PINNED: Readonly<Record<string, NotPinned>> = {
  // delete: the erase family removes or blanks what it names; nothing it reads is carried forward.
  delete_account: del('hard delete of a never-posted account; reads only whether the account is referenced'),
  delete_cost_center: del('hard delete of an unreferenced cost centre; reads only its references'),
  delete_draft: del('hard delete of an unposted journal draft; reads only the draft row'),
  delete_item: del('hard delete of an unreferenced item; reads its references (document lines, custom values) only to refuse'),
  item_categories_delete: del('hard delete of an empty category; reads its items only to refuse'),
  price_lists_unset_price: del('removes dated price rows of the named list and item'),
  price_lists_delete: del('removes the list and its dated prices; reads custom values only to remove them'),
  contacts_merge: del('tombstones the source contact onto the target, both named on the card; the contact rows are what is merged, not content it carries elsewhere'),
  // D235 W5 (C01 US-C01.11, .19): the deal erase pair, each behind its own setting (off by default).
  deals_delete: del('hard delete of a deal nothing points to; reads its quote link, activities, tasks, history, own field values and merged deals only to refuse has_links'),
  deals_merge: del('archives the second deal onto the survivor, both named on the card; moves activities, tasks, the quote link and (onto a survivor with lines) the lines, and books nothing'),
  contacts_anonymise: del('blanks the named contact\'s personal data; reads its documents and payment batches only to blank the copies'),
  files_delete: del('removes the file row and its bytes'),
  sign_requests_delete_draft: del('hard delete of an unsent signature request'),
  discard_dunning_run: del('removes a proposed run and frees its day'),
  discard_payment_batch: del('discards the batch; nothing is paid or transmitted'),
  agent_prose_delete: del('deletes the prose of one agent session'),
  migration_abandon_plan: del('abandons the plan and deletes its trial workspace'),
  discard_testmandant: del('deletes the trial workspace of the plan'),
  project_delete: del('hard delete of a draft project and its phases'),
  project_phase_delete: del('hard delete of a phase that no time, field value or file points at'),
  // D239 pj-perm-reopen: the reopen flips a closed project to active and records the reason; it reads only the status.
  project_reopen: st('reads only whether the project is closed; the reason is the payload, and no content of the project is carried into an effect'),
  po_delete: del('hard delete of an unreferenced draft order and its lines'),
  time_delete: del('hard delete of an open or submitted time row'),
  reports_delete: del('removes a report definition and its run history'),
  mail_reindex: del('drops and rebuilds the local search index of the mail account; no business content is consumed'),
  delete_backup: del('removes the backup file and its history row'),
  uninstall_plugin: del('removes the plugin\'s manifest and grants'),
  // immutable: the verb only accepts a record that can no longer change, and reads nothing else a
  // free verb can change in a way that alters the act.
  reverse_entry: imm('mirrors a posted, append-only entry; the account rows it reads have frozen numbers and types'),
  approve_entry: imm('a review mark on a posted, append-only entry'),
  fx_revaluation_reverse: imm('mirrors a posted revaluation run'),
  accrual_reverse: imm('mirrors a posted accrual'),
  provision_reverse: imm('mirrors a posted provision'),
  provision_release_reverse: imm('mirrors a posted release'),
  vat_settlement_reverse: imm('mirrors a posted MWST settlement'),
  reverse_payment: imm('mirrors a recorded payment; the documents and claims it reopens are read for their status only'),
  void_vendor_bill: imm('voids a posted bill by its reversing entry; the bill\'s accounting columns are frozen by a DB trigger'),
  // D237 (area 07): the corrections and the run's bill-side acts. A posted bill's accounting columns are frozen by
  // `vendor_bill_no_accounting_update`, a correction moves what the LEDGER holds for it, and the new value is the payload.
  update_vendor_bill_reference: pay('the new invoice number, reference and message are the payload; the bill is read to apply them and its accounting columns are frozen'),
  set_vendor_bill_hold: pay('the hold and its reason are the payload; a bill in a live run refuses'),
  write_off_migrated_vendor_bill: imm('writes off a carried-forward bill whose figures are frozen; the offset account and the reason are the payload'),
  resolve_bill_series_missed: st('makes or skips the periods a pause left waiting, as they stand at execution; each period is written once (a UNIQUE row), so a second approval finds nothing_missed'),
  approve_vendor_bill: imm('approves and posts the draft through post_vendor_bill\'s own path; a draft edit since the proposal changes what posts, which the card cannot pin, so the edit verb is governed under post too'),
  reclassify_vendor_bill: imm('moves the bill\'s expense leg as the ledger holds it (posting and corrections are append-only); the new account and cost centre are the payload'),
  correct_vendor_bill_vat: imm('reverses the bill\'s booked legs as the ledger holds them and books the payload\'s code on the frozen gross'),
  set_creditor_payment_options: pay('direct debit and the hold reason are the payload; the profile row is read to apply them'),
  remove_payment_batch_item: st('takes one bill out of a draft or generated run; the rest is written as a new run as it stands, and the removed bill is the payload'),
  confirm_creditor_iban: pay('the IBAN decided on is the payload (iban); a different IBAN waiting at execution refuses iban_changed'),
  release_payment_batch: st('releases a draft run as it stands; any change to its items writes a new run under a new id, which this release does not name'),
  post_vendor_credit: imm('posts the drafted credit, which no verb edits; void and record again is the only change'),
  apply_vendor_credit: pay('the bills and amounts are the payload; each is checked against its own and the credit\'s open amount at execution'),
  refund_vendor_credit: pay('the amount, date and bank account are the payload; the credit\'s open amount is checked at execution'),
  void_vendor_credit: imm('reverses the posted credit by its stored entry and releases its set-offs'),
  create_supplier_prepayment: pay('the supplier, amount, date and bank account are the payload; the supplier is read only for its role'),
  apply_supplier_prepayment: pay('the bill and amount are the payload; both open amounts are checked at execution'),
  release_bill_retention: imm('releases the amount frozen on the posted bill; the bill, the dates and the account are checked at execution'),
  refund_supplier_prepayment: pay('the amount, date and bank account are the payload; the open amount is checked at execution'),
  void_supplier_prepayment: imm('reverses the Anzahlung by its stored entry; one set off or refunded refuses'),
  asset_depreciation_run_reverse: imm('mirrors a posted depreciation run'),
  asset_private_share_reverse: imm('mirrors a posted private-share entry; the posting, line and reversal rows are append-only by DB trigger'),
  asset_depreciation_run_post: imm('a run\'s lines and amounts are frozen by DB triggers from the moment it is calculated; a new figure is a new run'),
  liquidity_plan_draft_batches: imm('a payment proposal and its lines are frozen by DB triggers (re-proposed, never edited); the bills it pays are posted'),
  inventory_valuation_reverse: imm('mirrors a posted valuation run'),
  inventory_adjust_reverse: imm('mirrors a posted adjustment; the reason code is read for the mirror\'s label only'),
  landed_cost_reverse: imm('mirrors an allocated landed-cost voucher'),
  // D171: the row is append-only by DB trigger and its entry is posted, so no pin could ever go stale.
  wage_journal_reverse: imm('mirrors a posted wage journal; the wage_journal_posts row is append-only by trigger'),
  goods_receipt_reverse: imm('reverses a posted, frozen goods receipt'),
  // D236 Einkauf (A55 supplier returns).
  supplier_return_reverse: imm('reverses a sent, frozen supplier return'),
  match_three_way_reverse: imm('reverses an immutable match header'),
  confirm_statement_gap: imm('the statements on both sides of the gap are imported bank facts'),
  revoke_statement_gap_confirmation: imm('the statements on both sides of the gap are imported bank facts'),
  apply_qr_match: imm('matches an imported incoming credit to an issued invoice; the issued invoice and its contact are read to settle, not to send'),
  override_qr_match: imm('matches an imported incoming credit to an issued invoice'),
  confirm_match: imm('matches an imported bank line to a posted bill or entry'),
  retry_automation_run: imm('re-sends the stored input of a stuck run, key included'),
  // payload: the payload is the effect.
  set_bank_sync_schedule: pay('mode and time are in the payload'),
  provision_release: pay('the released amount and target account are in the payload; the provision is posted'),
  record_payment: pay('amount, date, currency and allocations are in the payload; the counterparty is read for its name on the payment row'),
  allocate_payment: pay('the allocations are in the payload; the issued documents they settle are frozen'),
  create_bank_account: pay('name, IBAN and currency are in the payload'),
  update_bank_account: pay('the changed fields are in the payload'),
  set_bank_opening_balance: pay('amount, currency and date are in the payload'),
  set_role: pay('the new role is in the payload'),
  define_role: pay('the role name and capabilities are in the payload'),
  update_document_template: pay('the patch is in the payload'),
  update_automation_rule: pay('the patch is in the payload'),
  update_recurring_schedule: pay('the patch is in the payload'),
  notifications_deliver: pay('the event and its summary are in the payload; the recipient is a workspace user, whose preferences a governed seat may set only for itself (D161 N4)'),
  attach_receipt: pay('the receipt reference is in the payload; the bill is posted'),
  payroll_settlement_post: pay('every statement amount and the counter account are in the payload; the accounts resolve from settings at run time'),
  wage_journal_post: pay('the lines or the stored provider file are in the payload; mappingId is a provenance label only'),
  files_new_version: pay('the new content is in the payload'),
  files_link: pay('the link target is in the payload'),
  sign_requests_complete: pay('the signed content and its hash are in the payload'),
  vendor_portal_grant: pay('scopes and expiry are in the payload; the supplier reads the grant through the portal, nothing is mailed'),
  record_incoming_credit: pay('amount, value date and reference are in the payload'),
  import_camt: pay('the statement XML is in the payload'),
  import_camt_files: pay('the statement files are in the payload'),
  // D178 (D162): the file is in the payload, and a governed seat's CSV import is refused at draft time
  // unless its mapping is too (`prevalidateImportBankStatement`), so the saved mapping, which a person may
  // change before approving, is never what an approved CSV import reads.
  import_bank_statement: pay('the statement file is in the payload, and a drafted CSV import must carry its mapping there too (refused at draft time otherwise)'),
  set_bank_csv_mapping: pay('the whole mapping is in the payload; the Bankkonto is only where it is saved'),
  set_creditor_bank_profile: pay('the new IBAN is in the payload'),
  // Q02 (D242): the IBANs, the share and the garnishment are the payload; the employee row is read to check it exists.
  payroll_payout_profile_set: pay('the IBAN, the second account and its share and the garnishment are in the payload; the employee is read only to check that it exists'),
  // Q02: the amounts and the month are the payload; the payees come from the payout profile, which changes only
  // through payroll_payout_profile_set (governed under pay), and the run refuses an IBAN that differs from the list.
  payroll_net_pay: gov('the net amounts, the month and the IBANs the list names are in the payload; each payee is the payout profile, which changes only through payroll_payout_profile_set, governed under pay'),
  payroll_advance_post: gov('the amount, date and debit account are in the payload; the payee is the payout profile, which changes only through payroll_payout_profile_set, governed under pay'),
  // N03 (critic, findings 1 and 2): the recipe is in the payload, because a drafted save from a booked line
  // must name its legs (`legs_required` at draft time and at approval), and the slot it replaces is held by
  // the verb itself when the payload names it (`expectSlotStandardId`, refused `rule_slot_changed`).
  set_bank_standard: pay('the recipe (accounts, MWST codes, amounts) is in the payload: a drafted save from a booked line must name its legs and is refused at draft time and at approval otherwise; the line is an imported bank fact, read only for its counterparty and direction; the rule a save replaces is checked by the verb against expectSlotStandardId when the payload names it'),
  migration_record_approval: pay('the approval binds the check hash in the payload'),
  migration_waive_control: pay('the waiver reason is in the payload'),
  import_open_items: pay('the open items are in the payload'),
  checklist_item_complete: pay('the evidence is in the payload'),
  inventory_valuation_set_item_method: pay('the method and its date are in the payload'),
  inventory_valuation_opening: pay('the opening lines are in the payload'),
  // D241 an-io-import: every row (number, category code, cost, accumulated) and the cutover date are the payload;
  // the offset account is re-checked by asset_opening_balance at execution (this workspace, equity or liability).
  // D241: the bill and category are in the payload; the bill line is re-read and adopted at execution.
  asset_capitalise_from_bill: pay('the bill and the category are in the payload; the open bill line is re-read at execution and adopted, never posted twice'),
  asset_private_share_post: pay('the period and the left-out assets are the payload; the flagged vehicles and their shares are re-read at execution, and a month a standing posting booked is never booked again'),
  asset_import: pay('the rows and the cutover date are in the payload; each row is re-validated at execution and the offset account is re-checked by asset_opening_balance (equity or liability of this workspace)'),
  // state: a lifecycle flip.
  bank_channel_disconnect: st('ends the bank channel and destroys its keys'),
  revoke_member: st('ends a membership'),
  archive_role: st('archives a role'),
  resume_recurring_schedule: st('resumes a paused schedule; what it issues later is governed under issue'),
  end_recurring_schedule: st('ends a schedule'),
  skip_recurring_period: st('settles one period as skipped through the tick; the period and reason are the payload'),
  // D234 W3 (US-A12.16): the copy is the source Serie as governed update_recurring_schedule left it; pause and
  // resume (free) change nothing a copy takes (it starts fresh, auto-issue off).
  duplicate_recurring_schedule: gov('copies the positions, cadence and terms, which only governed update_recurring_schedule changes; the copy starts fresh with auto-issue off'),
  delete_recurring_schedule: del('removes a Serie that never ran; a run since the proposal refuses it (has_runs)'),
  pause_recurring_schedule: st('pauses a schedule; with resumeOn (the governed input) the resume day is the payload'),
  // Critic 0424 (finding 7): governed only with applyToPending; the patch and the reason are the payload.
  retainer_update: st('edits a Mandat; with applyToPending (the governed input) the patch and its audited reason are the payload, and the waiting periods are read live as every draft of them reads them'),
  run_due_recurring: st('the scheduleIds only narrow which due schedules the tick runs; each schedule is read live as every unattended tick reads it'),
  reopen_bank_line: st('returns a bank line to the inbox by reversal'),
  // D178 point 19: the answer is checked against the line's flag and state at approval (not flagged, not
  // open, a candidate it is not named against all refuse), so a stale proposal refuses rather than records.
  resolve_possible_duplicate: st('answers the flag on an imported bank line; the flag, the candidates and the line state are checked again at approval'),
  clear_bank_standard: st('retires a standard; nothing booked changes'),
  // N04 (D183): the Vorlage is named by a VERSION id, and a version never changes (an edit is a new row).
  set_vorlage_schedule: pay('the cadence, the day, the dates, the mode and the asked amounts are in the payload; the Vorlage is named by a version id and a version is immutable (an edit makes a new row), so the approval sets exactly the schedule it showed; a later version makes a post schedule propose until a person sets it again'),
  // D216 W3: the plan's digest is the pin. The booking re-plans at execution and refuses payout_breakdown_changed on
  // any difference (the events, the template, the codes, the overrides, the settings), so the approval books
  // exactly the plan the Vorschlag showed, or nothing.
  book_settlement_payout: pay('planSha256 in the payload digests every entry, line and event the booking posts and marks; the booking re-plans at execution and refuses payout_breakdown_changed on any difference, writing nothing'),
  migration_rollback_step: st('rolls a committed step back'),
  migration_close_plan: st('closes a finished plan; the steps it closes were committed through governed verbs'),
  implementation_project_close: st('closes an implementation project'),
  checklist_item_skip: st('skips an item, with the reason in the payload'),
  checklist_item_reopen: st('reopens an item'),
  checklist_abandon: st('abandons a run, with the reason in the payload'),
  // D00 S6: the mode is the payload; the item's stock, lots and serials are read only to refuse.
  item_set_tracking_mode: st('sets the tracking mode named in the payload; it reads the item\'s on-hand, lots and serials only to refuse'),
  // governed: what the act consumes only changes through governed verbs.
  set_default_document_template: gov('a template\'s content changes only through update_document_template, governed under customize; archiving is the only free change, and it falls back to the built-in default'),
  enable_plugin: gov('the manifest changes only through install_plugin, governed under plugin-install'),
  refresh_plugin_compat: gov('the manifest changes only through install_plugin, governed under plugin-install'),
  create_payment_batch: gov('the items are posted vendor bills, whose open amounts move only through governed pay verbs; the payee rows are pinned when the batch is generated and transmitted'),
  close_year: gov('sweeps the year\'s ledger, which changes only through governed posting verbs'),
  go_productive: gov('promotes the steps migration_commit_step committed, which is pinned'),
  // live: the act works on the state at execution time by design.
  bank_sync: { reason: 'live', why: 'fetches whatever the bank holds at execution time; that is what a sync is' },
  notifications_run_digest: { reason: 'live', why: 'a digest of the notifications due at execution time, to the user\'s own address' },
  // D243 R06: a new Kasse names an account or a cost centre only to take it; both are re-checked at execution.
  // D243 R01 to R03 (integration): the cash book's writes.
  book_cash_entry: gov('amount, direction, date, party and text are in the payload; the Kasse changes only through update_cash_register and the Grund (counter account, VAT code) only through set_cash_reason and archive_cash_reason, all governed; the counter account, cost centre and Belege are re-checked at execution and refused when unusable'),
  import_cash_book: gov('every row is in the payload; the Kasse changes only through the governed register verbs, and each row is checked at execution as book_cash_entry checks it'),
  record_cash_count: { reason: 'live', why: 'the counted figure and the denominations are in the payload; the expected balance is read from the posted ledger at execution, which is what a count measures' },
  confirm_cash_count: st('marks a stored, append-only count as confirmed by a second person; consumes none of its content'),
  reverse_cash_count: st('reverses one stored, append-only count on its own day with the reason in the payload; the entries it mirrors are read from the posted ledger at execution'),
  close_cash_day: st('seals one day of one Kasse against posting and issues its Z report from the posted ledger at execution; the Kasse changes only through governed verbs'),
  reopen_cash_day: st('lifts the seal of a closed day with the reason in the payload; consumes no content'),
  post_cash_takings: pay('the gross per VAT rate, the tenders and the day are in the payload; the Belege are anchors; the Kasse changes only through governed verbs; rates resolve by the supply date'),
  sell_voucher: pay('the amount, kind and number are in the payload; the Kasse and the revenue account are re-checked at execution'),
  create_cash_register: { reason: 'live', why: 'creates a new Kasse; the account it takes (live, an asset, used by no Kasse or Bankkonto) and the cost centre (live, this workspace) are checked at execution and refused otherwise' },
};

// --- what the structural test enforces about LIVE reads -----------------------------------------------

/** Why a table that a free verb can change may still be read live without a pin. */
export type LiveReadPolicy =
  /** Engine bookkeeping: the trace, the queue, the idempotency memo, the audit chain head. */
  | 'bookkeeping'
  /** The free changes can only make the act REFUSE (archive, cancel, status), never change what it does. */
  | 'gate-only'
  /** The free changes are presentation (names on screen, a template choice) or a view preference. */
  | 'presentation'
  /** The free writers touch columns no governed act reads (verified per column in the reason). */
  | 'unread-columns';

/**
 * THE TABLE CLASSIFICATION. Every table a governed act reads live that a free verb can change must be
 * here (or be pinned by the verb). `pin` means: an act that reads it must cover it in its pin or carry
 * a per-verb reason in `LIVE_READ_WAIVERS`.
 */
export const LIVE_READ_TABLES: Readonly<
  Record<string, { readonly policy: LiveReadPolicy | 'pin'; readonly why: string; readonly columns?: readonly string[] }>
> = {
  // pin: content an act consumes, freely changeable.
  contact: { policy: 'pin', why: 'email, address, name and language are what a send, a letter or a payment file uses; update_contact is free' },
  // D241 (area 11 Anlagen): a category's accounts and defaults are what a new asset takes; the two readers carry waivers.
  asset_category: { policy: 'pin', why: 'asset_category_update and asset_category_archive are free and change the accounts and defaults a new asset takes' },
  // D241: switching a depreciation method off can only make an act refuse (method_disabled), never change what it books.
  asset_depreciation_method_setting: { policy: 'gate-only', why: 'asset_depreciation_method_set_enabled only switches a method on or off; a switched-off method refuses (method_disabled), it never changes an amount or an account' },
  item: { policy: 'pin', why: 'the money columns (ITEM_MONEY_COLUMNS) a line, a move or a valuation reads; a person\'s update_item is free of the dial, and archive_item is free' },
  document: { policy: 'pin', why: 'a draft document is freely editable (update_document, quotes_update)' },
  document_line: { policy: 'pin', why: 'a draft document\'s lines are freely editable' },
  item_component: { policy: 'pin', why: 'a set\'s components drive the set test at issue (D00 S4a); item_components_set is free' },
  tax_code: { policy: 'pin', why: 'vat_code_upsert, vat_code_deactivate and vat_code_reactivate are free and change the rate or validity a line is taxed at (R2-B2)' },
  employee: { policy: 'pin', why: 'hr_employee_upsert is free and changes the payee contact of a reimbursement (N-c)' },
  // D240: a draft claim's lines are freely edited, deleted, split and duplicated; the claim pin carries them as its children.
  expense_line: { policy: 'pin', why: 'expense_line_upsert, expense_line_delete, expense_line_split and expense_claim_duplicate are free and change the amounts, codes and accounts a claim posts' },
  // K1 (US-C00.8): a client rate card names a contact in scope_ref, and the merge moves it (clash 6).
  rate_card: { policy: 'pin', why: 'rate_card_upsert and rate_card_end are free and change a client\'s card chain, which decides the rate every later hour is valued at and whether a merge moves the duplicate\'s cards' },
  // K1 (US-C00.25): a task hung on a contact carries free text the erasure redacts.
  task: { policy: 'pin', why: 'tasks_update is free and rewrites the title and notes, the text an act reads off the task' },
  dunning_config: { policy: 'pin', why: 'set_dunning_config is free and sets the fee, the fee income account and the fee tax code an issue books' },
  purchase_order: { policy: 'pin', why: 'a draft order is freely editable (po_upsert), and po_revise reopens one' },
  po_line: { policy: 'pin', why: 'a draft order\'s lines are freely editable' },
  goods_receipt_doc: { policy: 'pin', why: 'a draft receipt is freely editable (goods_receipt_upsert_lines)' },
  goods_receipt_doc_line: { policy: 'pin', why: 'a draft receipt\'s lines are freely editable, and goods_receipt_reject_lines decides held lines' },
  // D236 Einkauf (A55 supplier returns).
  supplier_return: { policy: 'pin', why: 'a draft return is freely edited (supplier_return_update) and cancelled; a sent one is linked, closed and reopened freely' },
  supplier_return_line: { policy: 'pin', why: 'a draft return\'s lines are freely replaced (supplier_return_update)' },
  time_entry: { policy: 'pin', why: 'open time rows are freely editable (time_update)' },
  cycle_count_line: { policy: 'pin', why: 'counts are recorded freely (inventory_stocktake_count)' },
  cycle_count_session: { policy: 'pin', why: 'a session is freely recounted or cancelled' },
  stocktake_line: { policy: 'pin', why: 'counts are recorded freely (stock_stocktake_count)' },
  po_amendment: { policy: 'pin', why: 'an amendment is freely submitted, rejected or cancelled' },
  po_amendment_line: { policy: 'pin', why: 'an amendment\'s lines are freely editable' },
  requisition: { policy: 'pin', why: 'a requisition is freely submitted, returned or rejected' },
  requisition_approval_task: { policy: 'pin', why: 'the approval tasks move with the requisition\'s free transitions' },
  delivery_note: { policy: 'pin', why: 'a draft note is freely re-rendered and its order cancelled' },
  sales_order: { policy: 'pin', why: 'an order is freely confirmed, invoiced or cancelled' },
  so_line: { policy: 'pin', why: 'an order\'s lines move with its free transitions' },
  ebill_deliveries: { policy: 'pin', why: 'ebill_prepare is free and rewrites the prepared delivery' },
  sign_request: { policy: 'pin', why: 'a request is freely withdrawn or has events recorded' },
  portal_grant: { policy: 'pin', why: 'a grant is freely revoked, and resolving it stamps it' },
  migration_plan: { policy: 'pin', why: 'the scope is free (migration_set_scope)' },
  migration_step: { policy: 'pin', why: 'trial loads and checks are free and restage a step' },
  migration_control_total: { policy: 'pin', why: 'control totals are declared freely' },
  migration_map: { policy: 'pin', why: 'maps are set freely (migration_set_map, migration_apply_map_template)' },
  inventory_reason_code: { policy: 'pin', why: 'reason codes are freely updated or archived' },
  expense_claim: { policy: 'pin', why: 'a claim is freely submitted or rejected' },
  provision: { policy: 'pin', why: 'a draft provision is freely discarded' },
  accrual: { policy: 'pin', why: 'a draft accrual is freely discarded' },
  recurring_schedule: { policy: 'pin', why: 'a schedule is freely paused' },
  // D237 (kr-rec-series): a pause (free) only makes the generator skip the series; what a period bills is the
  // template as created, and each period is written once.
  bill_series: { policy: 'gate-only', why: 'pause_bill_series is free and only stops or resumes a series; it never changes what a period bills' },
  // D234 W1: a Mandat's fee, VAT code and terms are freely edited (retainer_update) or closed (retainer_close).
  retainer: { policy: 'pin', why: 'a Mandat\'s fee, VAT code and terms are freely edited (retainer_update) or closed (retainer_close)' },
  // N04 (D183): set_vorlage_schedule reads the series' active schedule only to end it as replaced.
  vorlage_schedule: { policy: 'gate-only', why: 'read only to end the series\' active schedule as replaced; the free clear_vorlage_schedule only ends a schedule, which changes nothing the new one holds, and runs stay one per (series, period) by the UNIQUE run row' },
  asset: { policy: 'pin', why: 'the asset master (accounts, useful life, method) is freely updated (asset_update) or transferred' },
  // not pinned, with the reason a free change cannot alter the act.
  // Critic round 3 (N1): column-scoped. The free branches of update_company_profile (no mwstNo) and
  // set_creditor_profile (no IBAN) change the printed identity, so an act whose SQL reads those columns
  // pins them (WORKSPACE_IDENTITY); an act that reads the workspace for its tenant check, base currency,
  // VAT method or fiscal year is not bound, and those columns change freely only through
  // set_fiscal_config, which refuses once the ledger holds postings (needs_empty_ledger), archive (every
  // act then refuses) and a trial-workspace link.
  workspace: {
    policy: 'pin',
    columns: WORKSPACE_IDENTITY_COLUMNS,
    why: 'name, legal form, UID, MWST number and the creditor name, address and IBAN are what an issued invoice, its QR-bill, a reminder, a delivery note, a purchase order and a pain.001 file print; the free branches of update_company_profile and set_creditor_profile change them',
  },
  // P00 (D229): env_copy reads the channel row to randomize its Keychain locator in the copy; the free shop_disconnect only moves a connected channel to disconnected, which can only make a shop act refuse.
  shop_channel: { policy: 'gate-only', why: 'env_copy reads the channel row to randomize its locator in the copy and consumes no content as an effect; the free shop_disconnect only moves a channel to disconnected, which can only make a shop act refuse' },
  automation_rule: { policy: 'gate-only', why: 'read by the G01 dispatch after the act to fire rules; the free writers only archive or disable a rule, and what a rule may do is governed by its tier (ruleTier.ts)' },
  audit_head: { policy: 'bookkeeping', why: 'the head of the hash-chained audit log, advanced by every audited write' },
  // A41 (captureHold.ts): book_bank_line settles, and reopen_bank_line takes back, the receipt captures filed
  // on the line. Both read only a capture's id, status and filing link, never its figures.
  captures: { policy: 'bookkeeping', why: 'book_bank_line and reopen_bank_line read only the id, status and filing link of the captures filed on the line, to mark them settled or take them back (captureHold.ts); the posting never reads a capture figure, so a free capture_extract, capture_commit or capture_discard only changes which captures the settle finds, never what is booked' },
  agent_turn: { policy: 'bookkeeping', why: 'the agent trace (A35), read to delete or blank prose; no act books or sends from it' },
  // N01: the dispatchers (book_bank_lines, post_entries, call_tool) are free writes whose items run
  // through the transport seam, so under a draft dial they add pending Vorschläge (and a newer bank-line
  // Vorschlag supersedes an older one, D177). An approval reads only its OWN row; what a free change does to
  // it is a status move (superseded, stale), which can only make that approval refuse, never change it.
  agent_action: { policy: 'gate-only', why: 'the Vorschlag queue: an approval reads its own row, and a free dispatcher only adds pending rows or supersedes an older bank-line row, which can only make an approval refuse (already_rejected), never change what it does' },
  // N01 x N02 (integration): a free dispatcher's book_bank_line item drafts through the transport seam, and
  // since N02 a drafted item with `attach` stores its `sourcePath` receipts as pending rows bound to its OWN
  // new Vorschlag. An approval reads its own pending rows by its action id, and the receipt guard counts
  // another Vorschlag's reservation only when it is OLDER than the approval's own (`reservationBefore`), so
  // a freshly added row can only make a later act refuse (receipt_already_booked), never change what it books.
  stored_file_pending: { policy: 'gate-only', why: 'a free dispatcher only adds pending receipt rows bound to its own new Vorschlag; an approval reads its own rows by action id and only older reservations of others, so a new row can only make an act refuse, never change it' },
  agent_call: { policy: 'bookkeeping', why: 'the agent trace (A35), read to blank a contact\'s traces; no act books or sends from it' },
  agent_session: { policy: 'bookkeeping', why: 'the agent trace (A35), read to delete a session\'s prose; no act books or sends from it' },
  inbox_item: { policy: 'bookkeeping', why: 'the notification inbox; marking read or archiving changes nothing an act consumes' },
  notification_pref: { policy: 'unread-columns', why: 'a governed seat sets only its own preferences (D161 N4); a person\'s channel choice is theirs to change' },
  account: { policy: 'unread-columns', why: 'number and type are frozen; the free writers rename, archive (posting then refuses), flag cost centres (posting refuses a disallowed one), or set vat_code_default, which only proposals and the bank model read, never an executing act' },
  stored_file: { policy: 'unread-columns', why: 'the free writers change name, folder and retention; the bytes are content-addressed (stored_file_blob, which no free verb rewrites)' },
  // D252: archiving can also move which account a bill or a reminder names (D250 takes the ONE active account in a
  // currency), so the acts that resolve that account (issue_invoice, the legacy_live send_invoice, issue_dunning_run,
  // send_dunning_run, and a dunning_fee_reverse that re-resolves a frozen D251 account) pin the bank accounts that can
  // name it (`payment_bank_accounts_*`, D252 critic F3) whatever this classification says. Classing the table `pin`
  // would bind every act that reads an account at all (27 verbs, 8 even scoped to `is_qr_iban`), none of which
  // resolves a payment account, so a new resolver is held by review and by the D252 suite, not by this census.
  bank_account: { policy: 'gate-only', why: 'the free writers archive or unarchive an account; an act on an archived account refuses, and the acts whose payment account an archive can move pin the bank accounts that can name it (D252, D255)' },
  stock_location: { policy: 'gate-only', why: 'the free writers rename, re-parent, archive or set a warehouse default; every act names its location in its payload or its pinned record, and an archived location refuses' },
  aging_bucket_config: { policy: 'presentation', why: 'a view preference: it re-partitions open items into aging buckets for display; no total, posting or letter depends on it' },
  document_template: { policy: 'presentation', why: 'archiving is the only free change and falls back to the built-in default; a template\'s text changes only through update_document_template, governed under customize; the acts that freeze a default template at issue pin its content all the same (issue_template_*, D255 item 3)' },
  vendor_bill: { policy: 'unread-columns', why: 'capture_commit fills a DRAFT bill; the pinned acts on a bill pin it (post_vendor_bill, the matches), and every other reader takes a posted bill, whose accounting columns a DB trigger freezes' },
  // D237 (A45): link_bill_line sets only po_line_id and receipt_line_id, which no posting, payment or correction reads.
  vendor_bill_line: { policy: 'unread-columns', why: 'link_bill_line stores only the Einkauf match (po_line_id, receipt_line_id); the amount, account and VAT code columns an act prices are written by the draft edit, which the pinned acts pin' },
  payment_batch: { policy: 'gate-only', why: 'the only free writer is env_create, which writes into a NEW environment\'s data root, not this workspace' },
  bank_line_decision: { policy: 'gate-only', why: 'the only free writer is env_create, which writes into a NEW environment\'s data root, not this workspace' },
  plugin_manifests: { policy: 'gate-only', why: 'disable_plugin, the stop button, is the only free writer; enabling is governed' },
  inventory_config: { policy: 'gate-only', why: 'allow_negative_stock decides whether a move refuses, never what it books' },
  goods_receipt_config: { policy: 'gate-only', why: 'the over-receipt tolerance decides whether a receipt refuses, never what it books when it does not' },
  inventory_valuation_config: { policy: 'gate-only', why: 'enabling or disabling a method decides whether a method change refuses' },
  custom_field_def: { policy: 'gate-only', why: 'archive and confirm of a field definition; define_field is governed under customize' },
  // D235 W5 (C01): the deal erase pair consumes the deals it names; each reader carries a waiver saying how.
  deal: { policy: 'pin', why: 'deals_update, deals_move and deals_mark are free and change a deal; the governed deal acts (deals_delete, deals_merge) name the deals on the card and consume them as they are, each with a waiver' },
  custom_field_value: { policy: 'presentation', why: 'workspace-defined extra fields on a record, read by deletes to remove them; no act books or sends from them' },
  dispatch_texts: {
    policy: 'presentation',
    why: 'dispatch_text_upsert is governed, and since round 3 (N2) so is dispatch_text_reset of a slot holding saved text; the only free reset is of a slot with none, which changes nothing',
  },
  sync_publish_state: { policy: 'gate-only', why: 'the free writer is the stop button (sync_publish_disable)' },
  skonto_term: { policy: 'unread-columns', why: 'read by the payment proposal, whose lines are frozen once proposed (liquidity_plan_draft_batches drafts from the frozen plan)' },
  cost_center: { policy: 'gate-only', why: 'archive and unarchive only; posting to an archived cost centre refuses' },
  project: { policy: 'gate-only', why: 'read by project_delete to refuse a project that is not a draft' },
  project_phase: { policy: 'gate-only', why: 'read by project_delete to remove the phases' },
  // D239 B03: the budget plan rows of a project; project_delete only removes them with a draft.
  project_budget_policy: { policy: 'gate-only', why: 'read by project_delete to remove a draft project\'s budget plan with it' },
  project_budget_split: { policy: 'gate-only', why: 'read by project_delete to remove a draft project\'s budget split with it' },
  // D239 pj-rate-basis: the per-project rate basis row; project_delete reads it only to refuse or remove it with a draft.
  time_project_rate_basis: { policy: 'gate-only', why: 'read by project_delete to refuse a project in use or remove its rate basis with the draft; no act prices from it' },
  saved_reports: { policy: 'gate-only', why: 'read by reports_delete to remove the definition' },
  parallel_run_declaration: { policy: 'gate-only', why: 'read by implementation_project_close as a precondition' },
  checklist_run_item: {
    policy: 'gate-only',
    why: 'an agent-owned step completed freely (checklist_item_complete outside its governed attestation and sign-off branches) only moves a run toward its seal steps, which are governed and re-check their prerequisites; no act books or sends from a step\'s state',
  },
  migration_extraction_manifest: { policy: 'gate-only', why: 'read by the extraction checks before a trial load, not by a commit' },
  // N03 (D183): a booking reads the camt match config only for its PROVENANCE (which rule the ladder puts on
  // the line, recorded beside the decision); what it books, and whether it refuses, never depend on it.
  camt_match_config: { policy: 'bookkeeping', why: 'read by a bank booking only to record which Buchungsregel proposed it (N03 provenance); nothing it books or refuses depends on the match window or threshold' },
  // D236 Einkauf (slice LC): two free writers of the voucher. landed_cost_voucher_cancel only moves a DRAFT
  // to cancelled, which can only make a confirm or reverse refuse (invalid_transition); landed_cost_set_evv
  // writes evv_number / evv_document_id, which no governed act reads.
  landed_cost_voucher: { policy: 'gate-only', why: 'landed_cost_voucher_cancel only moves a draft to cancelled (a confirm then refuses); landed_cost_set_evv writes the Veranlagungsverfügung columns, which no governed act reads' },
};

// --- the column census (B-1, independent critic 13.10.2026) -------------------------------------------

/**
 * Why a column an approved act reads of a table its pin covers is NOT digested. The table census holds
 * which TABLES a pin covers; this holds the columns inside them, because a new column on an already
 * pinned table (D164 `document.supply_date` meeting D162's pin) is exactly what a table-level check
 * cannot see. The suite traces every pinned verb's approval and fails on any column it reads that is
 * neither in the pin (`pinnedColumnsFor`) nor named here. `id` and `workspace_id` (row identity and the
 * tenant) are exempt generically; everything else is named, so a column added later fails until
 * someone decides whether it is content.
 */
const STAMP = 'a who or when stamp of the record\'s own lifecycle; no act books, prices, prints or sends from it';
const ROW_KEY = 'an idempotency memo key, a token hash or a partner correlation id; it selects or deduplicates, it carries no content';
const LIFECYCLE = 'lifecycle state (the status and the reason recorded with a transition): the act reads it to refuse outside the state it acts from, so a free change can only make it refuse';
const RESULT = 'a result a governed act writes (its posting, movement, number, artefact or link): read to refuse a second run or to link the result, never as input to what the act books or sends';

function because(why: string, ...columns: string[]): Record<string, string> {
  return Object.fromEntries(columns.map((c) => [c, why]));
}

export const UNPINNED_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  accrual: {
    ...because(STAMP, 'created_at', 'created_by', 'discarded_at', 'posted_at', 'posted_by', 'reversed_at', 'reversed_by', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key', 'post_idempotency_key', 'reverse_idempotency_key'),
    ...because(LIFECYCLE, 'discard_reason', 'reverse_reason', 'status'),
    ...because(RESULT, 'entry_id', 'reversal_entry_id', 'storno_entry_id', 'storno_reversal_entry_id'),
  },
  asset: {
    ...because(STAMP, 'created_at', 'created_by', 'disposed_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(
      'the financial baseline and its convenience columns: an acquisition or opening balance seats cost and date from its own input, and once the asset leaves draft asset_update refuses them (financial_fields_locked); only governed acts (acquisition, capitalisation, depreciation, disposal) move them after that',
      'acquisition_cost_rappen', 'acquisition_date', 'accumulated_depr_rappen', 'net_book_value_rappen', 'last_depreciation_period', 'disposal_proceeds_rappen',
    ),
    ...because(
      'descriptive master data read with the row (SELECT *); no acquisition, capitalisation, disposal or opening posting reads it',
      'barcode', 'description', 'location_id', 'manufacturer', 'model', 'notes', 'responsible_user_id', 'serial_number', 'total_estimated_units', 'warranty_until',
    ),
    ...because(
      'D241 master data read with the row (SELECT *): purchase, supplier, insurance, VAT, leasing and Anhang facts the reports and the register show; no acquisition, capitalisation, disposal or opening posting books from them (the depreciation start, the cost centre and the rate are read by the run from its own draft, which a moved value makes stale_draft)',
      'cost_center_id', 'depreciation_start_date', 'input_tax_rappen', 'insurance_value_rappen', 'lease_end_date', 'lease_remaining_rappen',
      'ownership', 'pledged', 'private_share_bp', 'purchase_amount_minor', 'purchase_currency', 'purchase_document_id', 'purchase_document_type',
      'purchase_fx_rate', 'replacement_of_asset_id', 'retention_of_title', 'supplier_contact_id', 'vat_property_kind',
    ),
  },
  contact: {
    ...because(STAMP, 'created_at'),
    ...because('CRM tags and the drafting-assistant grounding switch; no act prints, sends or books from them', 'roles', 'segments', 'ledger_grounding_enabled'),
  },
  cycle_count_line: {
    ...because(STAMP, 'counted_at', 'counted_by'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'movement_id'),
  },
  cycle_count_session: {
    ...because(STAMP, 'cancelled_at', 'committed_at', 'committed_by', 'created_at', 'created_by'),
    ...because(LIFECYCLE, 'cancel_reason', 'status'),
    ...because(RESULT, 'inventar_document_id'),
    ...because('a free-text note and a line count of the pinned lines; the commit books from the lines', 'notes', 'total_lines'),
  },
  delivery_note: {
    ...because(STAMP, 'actor', 'created_at', 'issued_at', 'reversed_at', 'reversed_by'),
    ...because(LIFECYCLE, 'status', 'reversed_reason'),
    ...because(RESULT, 'artifact_document_id', 'number', 'shipped_on'),
    ...because(
      'D235 W4 (US-D03.29): the parcel, printed only when the note is rendered (a separate act) and never a quantity, price or code; an issue that names them states them in its own pinned input',
      'carrier', 'tracking_number', 'tracking_url', 'packages', 'weight_grams',
    ),
  },
  document: {
    ...because(STAMP, 'created_at'),
    ...because(ROW_KEY, 'accept_token_hash'),
    ...because(LIFECYCLE, 'decline_reason', 'status', 'accepted_by'),
    ...because(RESULT, 'number', 'posted_entry_id', 'rendered_template_id', 'rendered_template_snapshot', 'sent_to_email', 'issue_date'),
    ...because('recomputed by the issue from the pinned lines and their codes (A11 B-1); on an issued document frozen with it', 'tax_minor', 'total_minor'),
    ...because('fixed when the document is created (native or migrated, G21); read only by the transition guard', 'origin'),
    ...because('the quote revision chain (quotes_revise writes them on a NEW document); no issue, send or settlement reads them as content', 'supersedes_id', 'version'),
    ...because('written only by the credit-note derivation (the one writer, A13); a dunning run reads it to net credited invoices, which settles issued documents whose figures are frozen', 'credited_document_id'),
    ...because('the picks a quote acceptance stores once (C02 S5.5, `WHERE accepted_selection IS NULL`); read by a conversion to choose the lines, never by an issue, send or settlement', 'accepted_selection'),
  },
  document_line: {
    ...because(RESULT, 'source_line_position'),
    ...because(
      'the revenue account an invoice line booked, written only by the invoice issue itself (A11) and NULL on every draft; no free verb writes it, and a Gutschrift reads it from the ISSUED invoice line, which is frozen (A13)',
      'revenue_account_id',
    ),
    ...because(
      'when the line was filled from its item (D00 S1); a stamp, it moves no figure: the price, code and text it filled are the pinned columns themselves, and its one reader (the currency-patch refusal) only refuses',
      'filled_from_item_at',
    ),
    ...because(
      'the recorded basis of a set line (D00 S4a), written only by the invoice issue itself and NULL on every draft; the figures it records are the pinned components, items and codes',
      'set_basis',
    ),
    ...because(
      'D239: the service account an hours line books, written only by B02 when it drafts the line and when a rewrite moves the hours to their new line; no free verb takes it as input, and the issue stamps the account it booked on revenue_account_id',
      'account_override_id',
    ),
  },
  item_component: {
    ...because(STAMP, 'created_at'),
    ...because('the row id of a component; the set is read by set_item_id and component_item_id, both pinned', 'id'),
  },
  dunning_config: { ...because(STAMP, 'updated_at') },
  ebill_deliveries: {
    ...because(STAMP, 'created_at', 'transmitted_at', 'updated_at'),
    ...because(ROW_KEY, 'business_case_id', 'correlation_id', 'idempotency_key'),
    ...because(LIFECYCLE, 'partner_reason', 'partner_status', 'status'),
  },
  employee: {
    ...because(STAMP, 'created_at', 'created_by', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because('HR master data read with the row; a reimbursement pays the employee\'s payee contact (pinned) and reads none of these', 'ahv_nr', 'employment_pct', 'ends_on', 'starts_on'),
    ...because('D240: who receives the Pendenz and what a NEW draft line takes as a suggestion; an approval or a reimbursement reads none of these', 'approver_actor', 'default_cost_center_id', 'default_project_id'),
  },
  expense_claim: {
    ...because(STAMP, 'approved_at', 'created_at', 'created_by', 'reimbursed_at', 'submitted_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because(LIFECYCLE, 'reject_reason', 'status'),
    ...because(RESULT, 'payment_id', 'posted_entry_id', 'reversal_entry_id'),
    ...because('the snapshot of the pinned lines\' base amounts taken at submit (hr/schema.ts); a change of it needs a change of the lines, which the pin sees', 'total_base_minor'),
    // D240: the claim's own lifecycle, the results its governed acts write, and two labels.
    ...because(STAMP, 'cancelled_at', 'rejected_at', 'returned_at', 'approved_by'),
    ...because(LIFECYCLE, 'return_reason', 'approval_reason', 'payout_reason'),
    ...because(RESULT, 'number', 'settlement_entry_id', 'advance_offset_minor', 'payout_mode'),
    ...because('the payee fixed by the approve (the four-eyes act); no free verb writes it, and reimburse refuses payee_changed against the live contact', 'payee_contact_id'),
    ...because('the month a claim covers, a label on the list; the posting date follows the lines and spesen.posting_date', 'period'),
    ...because('critic 25.11 P2: the claimant\'s login stamped once at submit, which four-eyes reads; no free verb writes it and the posting reads none of it', 'claimant_actor'),
  },
  expense_line: {
    ...because(STAMP, 'created_at', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because('derived ONCE at line time from the pinned amount, currency, rate and code (A05, the FX conversion), so a change of it needs a change of a pinned column', 'amount_base_minor', 'tax_base_minor'),
    ...because('D240: the line\'s merchant, invitation and own-note text, the rule warnings and the re-billing flag; the posting reads none of them', 'merchant', 'merchant_vat_no', 'own_note', 'guests', 'venue', 'purpose', 'warnings_json', 'billable', 'tax_manual'),
    ...because('D240: the km or meal quantity and price, which set the pinned amount once at line time, and the reason a price differs from the category rate (critic 25.11 P5)', 'quantity_milli', 'unit_price_minor', 'unit_price_reason'),
    ...because('D240: set once from the category at line time; a salary-class line is left out of the posting and a company-card line books on the card account, both changed only by an edit of the draft line, which moves its updated amount or category in the pin', 'lohnausweis_class', 'paid_by'),
  },
  goods_receipt_doc: {
    ...because(STAMP, 'cancelled_at', 'created_at', 'created_by', 'posted_at', 'posted_by', 'reversed_at', 'reversed_by', 'updated_at'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because(LIFECYCLE, 'cancel_reason', 'status'),
    ...because(RESULT, 'number', 'has_over_receipt'),
    ...because('the expected delivery date, read by the supplier-performance report only', 'expected_at'),
    // D236 Einkauf (receipt slice).
    ...because(RESULT, 'rest_closed'),
    ...because(
      'the delivery\'s paperwork (ek-gr-dn-ref, ek-gr-carrier: the supplier\'s delivery note number, the carrier, the shipment number), kept for the trail and searched by the list; a post, accept or match books the pinned lines and prints nothing',
      'supplier_delivery_note', 'carrier', 'tracking',
    ),
    ...because(
      'the receipt\'s own header, digested by the goods_receipt pin a post or accept approves; receipt_record writes it itself from its pinned order and its own input in the same call and reads it back to answer',
      'default_location_id', 'note', 'supplier_contact_id',
    ),
  },
  // D236 Einkauf (A55 supplier returns).
  supplier_return: {
    ...because(STAMP, 'cancelled_at', 'closed_at', 'closed_by', 'created_at', 'created_by', 'reversed_at', 'reversed_by', 'sent_at', 'sent_by', 'updated_at'),
    ...because(LIFECYCLE, 'cancel_reason', 'status'),
    ...because(RESULT, 'number', 'credited_gross_minor'),
    ...because('the settings in force, written by the send itself (read back only for the answer)', 'reopen_mode', 'credit_mode'),
  },
  supplier_return_line: {
    ...because(RESULT, 'movement_id', 'trail_line_id', 'reversal_movement_id', 'reversal_trail_line_id', 'reopened_qty'),
  },
  goods_receipt_doc_line: {
    ...because(STAMP, 'recognised_at', 'rejected_at'),
    ...because(LIFECYCLE, 'reject_reason'),
    ...because(RESULT, 'movement_id', 'reversal_movement_id', 'reversal_trail_line_id', 'trail_line_id', 'over_receipt_qty', 'billed_qty'),
    ...because('the order a line came from (its order line is pinned) and the display position', 'po_id', 'line_no'),
    // D236 Einkauf (receipt slice).
    ...because(
      'written by the post itself from the pinned order line (its VAT code and the order version it was received against) and NULL on every draft line; a posted receipt\'s lines are frozen, so a match reads them as booked',
      'tax_code', 'po_version_no',
    ),
    ...because('whether the pinned unit cost was typed rather than derived (ek-gr-cost); the cost itself is pinned and is what the post books', 'cost_overridden'),
    ...because(
      'the rate the line\'s unit cost was converted at (ek-gr-fx), digested by the goods_receipt and purchase_order pins; a supplier return reads it with the POSTED receipt line, which is frozen, and credits the stored unit cost',
      'fx_rate', 'fx_rate_basis',
    ),
    ...because(
      'the line\'s placement and text, digested by the goods_receipt pin a post or accept approves; receipt_record writes them itself in the same call and reads them back, and a match reads quantities and costs, never these',
      'description', 'location_id', 'lot_id', 'serial_id', 'note',
    ),
  },
  inventory_reason_code: {
    ...because(STAMP, 'created_at', 'created_by', 'updated_at'),
    ...because('the reason\'s label text for display; the movement books by the code', 'description'),
  },
  item: {
    ...because('the low-stock threshold an attention notice compares against after a move; nothing booked depends on it', 'reorder_point_qty'),
    ...because(
      'whether the item is a draft or active (D00 U1); a catalog marker, it moves no quantity, price, code or account a stocktake counts or books',
      'status',
    ),
    // D00 S6: the waived item columns (ITEM_COLUMN_WAIVERS, itemMoneyColumns.ts), identity or display only, which a
    // catalog act reads back to answer or to match; none is read for an amount, a VAT code or an account.
    ...because('the grouping tree (D00 S6 waiver); no posting, valuation or price reads it', 'category_id'),
    ...because('when the row was made (D00 S6 waiver); identity, answered back only', 'created_at'),
    ...because('the sales text a filled line takes (D00 U1, S6 waiver); display text, never an amount', 'description'),
    ...because('an internal note (D00 U1, S6 waiver); never printed and never read for an amount', 'note'),
    ...because('the Artikelnummer an import or upsert matches by (D00 S6 waiver); identity, the item_by_sku record digests it as its key', 'item_sku'),
  },
  migration_map: { ...because('a provenance label of where a map came from (template or hand set); the commit applies the pinned entries', 'provenance') },
  migration_plan: {
    ...because(STAMP, 'closed_at', 'created_at', 'created_by'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'backup_ref'),
    ...because('the plan\'s Testmandant, a sibling workspace a trial load writes into; a commit to this workspace does not read its rows', 'testmandant_workspace_id'),
  },
  migration_step: {
    ...because(STAMP, 'committed_at', 'created_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'last_check_id'),
  },
  po_amendment: {
    ...because(STAMP, 'applied_at', 'applied_by', 'cancelled_at', 'cancelled_by', 'created_at', 'created_by', 'rejected_at', 'rejected_by', 'submitted_at', 'submitted_by'),
    ...because(ROW_KEY, 'idempotency_key'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'to_version_id'),
    ...because('the rate the apply itself used (ek-amd-fx), written by the apply and NULL on a draft; the order\'s rate it starts from is pinned with the order', 'fx_rate'),
  },
  po_line: {
    ...because('where the pinned line price came from (ek-line-price-show: a supplier price, the item, a blanket, typed), a display hint; the price itself is pinned', 'price_source'),
    ...because('the agreement line a call-off line draws on (D236 W3); it gave the line its agreed price at po_upsert, which is pinned, and a call-off above the remaining quantity only warns', 'blanket_line_id'),
  },
  po_amendment_line: {
    ...because('the order line as it stood when the amendment was drafted, kept for the diff view; the apply writes the pinned after values onto the order line, which is pinned beside it', 'before_description', 'before_qty', 'before_unit_price_rappen', 'before_tax_code'),
  },
  portal_grant: {
    ...because(STAMP, 'created_at', 'created_by', 'last_resolved_at', 'revoked_at', 'sent_at', 'updated_at'),
    ...because(ROW_KEY, 'minted_draft', 'token_hash'),
    ...because(RESULT, 'local_artifact_json'),
  },
  provision: {
    ...because(STAMP, 'created_at', 'created_by', 'discarded_at', 'posted_at', 'posted_by', 'reversed_at', 'reversed_by'),
    ...because(ROW_KEY, 'idempotency_key', 'post_idempotency_key', 'reverse_idempotency_key'),
    ...because(LIFECYCLE, 'discard_reason', 'reverse_reason', 'status'),
    ...because(RESULT, 'entry_id', 'reversal_entry_id'),
  },
  purchase_order: {
    ...because(STAMP, 'created_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'number', 'sent_artifact_ref', 'revision'),
    ...because('the CHF conversion of the pinned total at the pinned rate (H-FX), stored at creation', 'total_base_rappen'),
    ...because('printed on the order itself (po_send pins them) and copied into its version snapshot; a receipt or a match books quantities and costs from the pinned lines', 'expected_on', 'note'),
    ...because('the source a converted order came from (provenance link)', 'source_document_id', 'source_document_type'),
    // D236 Einkauf (PO slice). The printed header (poPdf.ts) is digested by the purchase_order record that po_send,
    // receipt_record and the matches pin; these reasons hold for the receipt post or accept and the amendment apply,
    // which reach the order through PO_AS_DEP and book from its pinned lines.
    ...because(
      'printed on the order by po_send, whose purchase_order pin digests it; a receipt post or accept and an amendment apply book from the pinned order lines and print nothing of the header',
      'order_date', 'supplier_reference', 'deliver_to_kind', 'deliver_to_contact_id', 'deliver_to_text', 'payment_terms_days',
      'incoterm', 'incoterm_place', 'ship_via', 'header_text', 'footer_text', 'language',
    ),
    ...because(
      'the receiving location a NEW receipt defaults to (receipt_record pins it with the order); a post or accept books each receipt line\'s own pinned location',
      'location_id',
    ),
    ...because('the project head a line takes at po_upsert (ek-po-project-head); every line stores its own project_id, which the pins digest', 'project_id'),
    ...because('whether the pinned expected date was typed or follows the lead time (ek-po-dates); the date itself is pinned', 'expected_on_manual'),
    ...because('the buyer who owns the order (ek-po-buyer), for the list and the attention routing; never printed, priced or booked', 'owner_id'),
    ...because(
      'the supplier\'s confirmation (ek-po-confirm-by: the dates po_confirm_record records after the send, and the date it is chased by); read by the overdue scan and the list, never printed, priced or booked',
      'confirmed_on', 'confirmed_delivery_on', 'confirm_by',
    ),
    ...because(LIFECYCLE, 'cancel_reason', 'approval_status'),
    ...because(STAMP, 'approved_by', 'approved_at', 'overdue_notified_on'),
    ...because(RESULT, 'sent_at', 'sent_file_id', 'mailed_at', 'mailed_to', 'mailed_file_id'),
    // D236 W3 (blankets, drop shipment).
    ...because(
      'whether the order is a Rahmenbestellung, fixed when it is created; a receipt or a match reads it only to refuse a blanket (blanket_not_receivable, no candidate), so it can only make an act refuse',
      'kind',
    ),
    ...because(
      'the blanket a call-off draws on and the blanket\'s term, fixed or checked when the call-off is created (po_upsert); the agreed price it gave each line is the pinned line price, and an overrun only warns',
      'blanket_id', 'valid_from', 'valid_to',
    ),
    ...because('the sales order a drop-ship order was raised from (provenance); a receipt delivers by each line\'s so_line_id, which the pins digest', 'sales_order_id'),
  },
  requisition: {
    ...because(STAMP, 'approved_at', 'closed_at', 'created_at', 'created_by', 'submitted_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'number'),
  },
  requisition_approval_task: { ...because(STAMP, 'created_at', 'decided_at') },
  sales_order: {
    ...because(STAMP, 'actor', 'created_at', 'confirmed_at', 'confirmed_by', 'cancelled_at', 'cancelled_by', 'closed_at', 'closed_by'),
    ...because(LIFECYCLE, 'cancel_reason', 'closed_reason'),
    ...because(RESULT, 'number'),
    ...because(
      'D235 W1: the order header, read with the order row (SELECT *); a delivery note issue or reversal moves the pinned quantities, and the Lieferschein prints these only when it is rendered, a separate act',
      'customer_reference', 'delivery_address', 'intro', 'outro', 'payment_terms_days',
    ),
    ...because(
      'read with the order row (SELECT *); a delivery note carries the order\'s number and quantities, never a price, rate, date or note of the order',
      'expected_on', 'fx_rate', 'notes', 'order_date', 'quote_id', 'supply_date',
    ),    ...because(
      'D235 W2 (US-D03.30): the Auftragsbestätigung filed last and its last send, written by the render and the send themselves; the send carries the filed bytes, and a changed order files a new version',
      'confirmation_file_id', 'confirmation_hash', 'confirmation_sent_at', 'confirmation_sent_to',
    ),
    ...because(
      'D235 W4 (US-D03.28): read only by delivery_note_create, which drafts and moves nothing; the issue moves the pinned lines',
      'ship_policy',
    ),
    ...because(
      'D235 W4 (US-D03.35): the hold, read by the delivery and invoice verbs only to refuse (order_on_hold); it changes no quantity, price or text, and an approval while held is refused at execution',
      'on_hold', 'hold_reason', 'release_reason',
    ),
    ...because(STAMP, 'hold_at', 'hold_by', 'release_at', 'release_by'),
  },
  sign_request: {
    ...because(STAMP, 'created_at', 'requested_by', 'sent_at', 'signed_at', 'updated_at', 'viewed_at'),
    ...because(ROW_KEY, 'provider_ref'),
    ...because(LIFECYCLE, 'declined_reason', 'expired_reason', 'status'),
    ...because(RESULT, 'signed_file_id'),
    ...because(
      'the request envelope: the file hash, signer and message frozen from the pinned columns when the draft was created, plus an append-only event trail; the free event recorder only moves a request to a state in which send refuses (`document_sha256` is the file hash it froze, the file itself being pinned)',
      'local_artifact_json', 'document_sha256',
    ),
  },
  so_line: {
    ...because(STAMP, 'created_at'),
    ...because(
      'read with the order lines (SELECT *); a delivery note books quantities by item, never a price, rate or date of the order line',
      'backorder_qty', 'fx_rate', 'invoiced_qty', 'supply_date', 'supply_period_end', 'unit_price_base_rappen',
    ),
    ...because(RESULT, 'source_line_position'),
    ...because(
      'D235 W1: read with the order lines (SELECT *); a note carries stock lines only (a charge line never ships) and moves the pinned quantities, bounded by the pinned qty, whatever was struck before',
      'ancillary', 'closed_qty',
    ),
  },
  time_entry: {
    ...because(STAMP, 'approved_at', 'approved_by', 'created_at', 'locked_at', 'submitted_at', 'updated_at'),
    ...because(LIFECYCLE, 'status'),
    ...because(RESULT, 'invoice_line_id'),
    ...because('the rate the entry was priced at, read with the row; approve and lock flip the status and price nothing', 'cost_rate_minor', 'rate_card_id', 'rate_scope'),
    // D239: written only by B02's claim and release (the status an hour returns to), never by a free verb's input.
    ...because(RESULT, 'billed_from_status'),
    ...because('D239 references and reasons on the entry (a contact person, a ticket, an audited override, why it was sent back); words that price nothing and that approve and lock never carry forward', 'contact_person_id', 'external_ref', 'override_reason', 'return_reason'),
  },
};

/**
 * Per-verb reasons for a `pin` table an act reads live without pinning it: the read is not content
 * of the act (a name on a row, a status check that can only refuse).
 */
const ISSUED = 'settles or reverses ISSUED documents only (a draft refuses), whose figures are frozen; the free writers of `document` edit drafts';
const CONTACT_NAME = 'reads the contact to check it (exists, role, not archived or merged) and for its name on a row; no address or email of it is printed or sent';
const STATUS_GATE = 'reads the row\'s status; the free writer only moves a draft to a state in which this verb refuses';
const MIGRATION_STATE = 'a lifecycle step on the plan; the content it moves was committed through migration_commit_step, which pins the step, its rows, maps and source';
const ENV = 'copies or resets an environment\'s data root wholesale; it consumes no row\'s content as an effect';

/** D239 pj-proj-delete, pj-proj-phase-edit: a census that counts what points at a project or phase. */
const PROJECT_USE_CENSUS =
  'the project_referenced / phase_referenced census (src/core/projects) counts the rows that point at the project or phase by foreign key; it can only make the delete refuse, never change what is deleted';

const FILE_REFERENCE_GUARD =
  'the file_in_use guard (src/core/files/files.ts fileReferences) reads whether any row points at the file by foreign key; it can only make the delete refuse, never change what is deleted';

/** D192 point 2: the asset is read only to NAME it in the `invoice_cleared_by_disposal` warning. */
const CLEARED_WARNING =
  'reads the asset (number) and its disposal row only to name them in the invoice_cleared_by_disposal warning (D192 point 2); nothing the act posts or prints comes from the asset';
/**
 * D192 point 11: the Abgrenzungen a disposal reads are those of the reserved asset_transaction: namespace,
 * created and posted in the one transaction that creates them (never a draft at rest). The only free
 * writer of `accrual`, accrual_discard, takes drafts only and refuses that namespace first
 * (accrual_backs_disposal), so no free verb can change what is read.
 */
const DISPOSAL_ABGRENZUNG =
  'reads only Abgrenzungen of the reserved asset_transaction: namespace (posted in the transaction that creates them, never a draft); accrual_discard, the one free writer of accrual, refuses that namespace (accrual_backs_disposal), so no free verb changes what is read';

/** D235: an invoice reads the order it came from only to refuse or to name it (see the entries below). */
const ORDER_OF_INVOICE =
  'reads the order lines the invoice\'s own links name (the issue guard can only refuse) and the order row to name it and re-derive its status; the texts and Zahlungsfrist the invoice carries were frozen on the document';
/** D235 W4: a hold or a release reads the order's notes and documents only to answer the order view. */
const ORDER_VIEW_ONLY = 'read only to answer the order view after the write; the hold writes the flag and the reason, nothing else';
/** D235: a Lieferschein reads its order's linked documents only to derive the order status or refuse. */
const ORDER_DOCUMENTS =
  'reads the documents linked to the note\'s order lines only to re-derive the order status and, on a reversal, to refuse already_invoiced; the stock it moves is its pinned lines';

/** D01 §11: a Lieferschein reversal reads committed counts only to refuse `counted_since_issue`. */
const COMMITTED_COUNT_GUARD =
  'reads committed counts only, to refuse counted_since_issue; a committed session and its lines change through no free verb (count, recount and cancel refuse a session that is not open)';

export const LIVE_READ_WAIVERS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // D237 (area 07): every bill-side act reads the supplier for its role and name only; the corrections and the
  // credit price with the VAT code as the ledger holds it (posted legs) or as the payload names it.
  update_vendor_bill_reference: { contact: CONTACT_NAME },
  set_vendor_bill_hold: { contact: CONTACT_NAME },
  write_off_migrated_vendor_bill: { contact: CONTACT_NAME },
  reclassify_vendor_bill: { contact: CONTACT_NAME },
  approve_vendor_bill: { contact: CONTACT_NAME, tax_code: 'posts the draft at the code stored on it; a code deactivated since the proposal refuses archived_tax_code at A02' },
  correct_vendor_bill_vat: {
    contact: CONTACT_NAME,
    tax_code: 'reverses the posted legs as the ledger holds them and prices the payload\'s code; a code deactivated since the proposal refuses archived_tax_code at A02',
  },
  post_vendor_credit: {
    contact: CONTACT_NAME,
    tax_code: 'posts the drafted credit at the code stored on it; a code deactivated since the proposal refuses archived_tax_code at A02',
  },
  apply_vendor_credit: { contact: CONTACT_NAME },
  refund_vendor_credit: { contact: CONTACT_NAME },
  void_vendor_credit: { contact: CONTACT_NAME, tax_code: 'reverses the posted credit by its stored entry; the VAT legs are the posted ones, not recomputed' },
  create_supplier_prepayment: { contact: CONTACT_NAME },
  apply_supplier_prepayment: { contact: CONTACT_NAME },
  release_bill_retention: { contact: CONTACT_NAME },
  refund_supplier_prepayment: { contact: CONTACT_NAME },
  void_supplier_prepayment: { contact: CONTACT_NAME },
  confirm_creditor_iban: { contact: CONTACT_NAME },
  set_creditor_payment_options: { contact: CONTACT_NAME },
  remove_payment_batch_item: { contact: CONTACT_NAME },
  release_payment_batch: { contact: CONTACT_NAME },
  import_pain002: { contact: CONTACT_NAME },
  run_due_bill_series: { contact: CONTACT_NAME },
  resolve_bill_series_missed: { contact: CONTACT_NAME },
  // D192: the warning and the disposal's own Abgrenzungen (see the two constants above).
  issue_credit_note: { asset: CLEARED_WARNING },
  asset_dispose: { accrual: DISPOSAL_ABGRENZUNG },
  asset_transaction_reverse: { accrual: DISPOSAL_ABGRENZUNG },
  // N01 critic follow-up: the erasures that pass through `deleteFile` read the referencing tables only to
  // refuse `file_in_use`.
  files_delete: { sign_request: FILE_REFERENCE_GUARD, expense_line: FILE_REFERENCE_GUARD },
  gl_archive_purge: { sign_request: FILE_REFERENCE_GUARD, expense_line: FILE_REFERENCE_GUARD },
  // D239: the project and phase deletes read every referencing table only to refuse.
  project_delete: { time_entry: PROJECT_USE_CENSUS, retainer: PROJECT_USE_CENSUS, requisition: PROJECT_USE_CENSUS, po_line: PROJECT_USE_CENSUS, purchase_order: PROJECT_USE_CENSUS, vendor_bill: PROJECT_USE_CENSUS, expense_line: PROJECT_USE_CENSUS, time_project_rate_basis: PROJECT_USE_CENSUS, rate_card: PROJECT_USE_CENSUS },
  project_phase_delete: { time_entry: PROJECT_USE_CENSUS },
  // Settlement of issued documents.
  record_payment: { document: ISSUED, contact: CONTACT_NAME, asset: CLEARED_WARNING },
  allocate_payment: { document: ISSUED, contact: CONTACT_NAME },
  apply_qr_match: { document: ISSUED, contact: CONTACT_NAME },
  override_qr_match: { document: ISSUED, contact: CONTACT_NAME, expense_claim: 'reads a reimbursed claim to reopen it; claims move freely only between draft, submitted and rejected, where this verb refuses' },
  reverse_payment: { document: ISSUED, expense_claim: 'reads a reimbursed claim to reopen it; claims move freely only between draft, submitted and rejected, where this verb refuses' },
  confirm_match: { contact: CONTACT_NAME },
  // Inert drafts a pinned verb acts on later.
  propose_dunning_run: {
    document: 'a proposed run is inert (it books and sends nothing); issue_dunning_run pins the run, its items, the debtors, the dunned invoices and the dunning setup as they stand when the person approves the issue',
    contact: 'a proposed run is inert; issue_dunning_run and send_dunning_run pin the debtors',
    dunning_config: 'a proposed run is inert; issue_dunning_run pins the dunning setup it books with',
  },
  create_payment_batch: {
    contact: 'the batch is an inert draft; generate_pain001 and payment_batch_transmit pin the batch, its items and its payees',
    workspace: 'freezes the debtor name and IBAN onto the inert draft batch; generate_pain001 and payment_batch_transmit pin those frozen columns and the workspace identity',
  },
  set_creditor_profile: { workspace: 'the new payee name, address and IBAN are the payload; the current row is read to merge them' },
  // Q02 (D242): the profile is the payload; the employee row is read only to check it exists.
  payroll_payout_profile_set: { employee: 'reads the employee only to check that it exists; no employee column is written into the profile or carried forward' },
  // Q02: the money goes to the payout profile's IBAN (governed under pay); the employee row gives only the name the
  // file carries beside that IBAN, and the workspace only the debtor name A18 prints (the create_payment_batch rule).
  payroll_net_pay: {
    employee: 'reads the employee for the creditor name printed beside the IBAN; the IBAN and the amounts come from the payout profile (governed under pay) and the payload',
    workspace: 'reads the company name as the debtor name the file carries, the A18 rule; the debit account and its IBAN are named in the payload',
  },
  payroll_advance_post: {
    employee: 'reads the employee for the creditor name printed beside the IBAN; the IBAN comes from the payout profile, governed under pay',
    workspace: 'reads the company name as the debtor name the file carries, the A18 rule; the amount and the debit account are in the payload',
  },
  vat_configure: { workspace: 'reads the VAT columns it sets (method, timing, registration); the identity columns the row read returns are not part of its effect' },
  discard_orphan_testmandant: { workspace: 'deletes a trial workspace; nothing of its identity is carried forward' },
  liquidity_plan_draft_batches: {
    contact: 'drafts inert payment batches from the frozen plan lines; generate_pain001 and payment_batch_transmit pin each batch and its payees',
    workspace: 'freezes the debtor name and IBAN onto inert draft batches; generate_pain001 and payment_batch_transmit pin them',
    document: 'reads open receivables for the liquidity forecast refresh, not for the drafted batches, whose figures come from the frozen plan lines',
    tax_code: 'reads codes for the forecast\'s VAT lines, not for the drafted batches',
    recurring_schedule: 'reads schedules for the forecast, not for the drafted batches',
    // D234 W4 (US-B04.27): Mandat fees join the forecast; the drafted batches never read them.
    retainer: 'reads Mandate for the forecast\'s fee inflows, not for the drafted batches',
  },
  requisition_convert_to_po: {
    purchase_order: 'creates a NEW draft order; po_send pins it, its lines, items and supplier when it is sent',
    po_line: 'creates the NEW draft order\'s lines and reads them back to answer; po_send pins them when the order is sent',
  },
  // Ticks: the scheduler's own act, live by design (D161.1: gated for the agent's own call only).
  run_due_recurring: {
    recurring_schedule: 'issues the schedules due at execution; their content is frozen at creation and changes only through governed update_recurring_schedule (pause is free and only skips a schedule)',
    document: 'reads template and prior documents of due schedules; the invoices it issues are built from the frozen schedule lines',
    document_line: 'reads the lines of the documents a due schedule produced before; the new invoice is built from the frozen schedule lines',
    contact: 'the customer of a due schedule, read as every unattended scheduler run reads it (the scheduler keeps running, D161.1)',
  },
  run_due_automations: {
    item: 'the tick fires the rules due at execution; what each rule does is governed by its own tier (ruleTier.ts)',
    migration_plan: 'the tick fires the rules due at execution; what each rule does is governed by its own tier (ruleTier.ts)',
  },
  // Status gates and lifecycle flips.
  accrual_reverse: { accrual: STATUS_GATE },
  provision_release: { provision: STATUS_GATE },
  provision_reverse: { provision: STATUS_GATE },
  provision_release_reverse: { provision: STATUS_GATE },
  sign_requests_complete: { sign_request: STATUS_GATE },
  sign_requests_delete_draft: { sign_request: STATUS_GATE },
  portal_quote_accept: { portal_grant: 'reads the grant to check the token is live; revoking it (free) makes the accept refuse' },
  vendor_portal_grant: { portal_grant: 'reads the supplier\'s existing grants; revoking one (free) changes nothing this grant opens', contact: 'reads the contact to check it is a supplier; the link is returned, not mailed' },
  create_recurring_schedule: { recurring_schedule: 'reads existing schedules for the duplicate check; pausing one (free) changes nothing this schedule holds' },
  // D234 W3 (US-A12.16): the copy takes the source's positions, cadence and terms, which only governed
  // update_recurring_schedule changes (pause and a free create change nothing the copy takes), and checks the
  // customer exists; the delete reads only whether the Serie ran, and a run since the proposal refuses it.
  duplicate_recurring_schedule: {
    recurring_schedule: 'reads the source Serie; what it copies changes only through governed update_recurring_schedule, and pause (free) is not copied (the copy starts active, auto-issue off)',
    contact: 'reads the customer only to check it exists in this workspace (needs_customer otherwise); nothing of it is printed or sent',
  },
  delete_recurring_schedule: { recurring_schedule: 'reads the Serie to check it exists and never ran; a run since the proposal refuses the delete (has_runs)' },
  update_recurring_schedule: { recurring_schedule: 'reads the schedule the patch applies to; the patch is the payload, and pause (free) only stops it running' },
  resume_recurring_schedule: { recurring_schedule: 'a lifecycle flip on a paused schedule' },
  end_recurring_schedule: { recurring_schedule: 'a lifecycle flip' },
  skip_recurring_period: {
    recurring_schedule: 'reads the schedule to check the period is its own and not yet settled; the period is the payload',
    document: 'reads only whether a draft of that period still waits, to refuse the skip; nothing of the document is consumed',
  },
  pause_recurring_schedule: { recurring_schedule: 'a lifecycle flip; the resume day is the payload, and what a resume later bills is the schedule as governed update_recurring_schedule left it' },
  // Critic 0424 (finding 7): the patch and the reason are the payload; the Mandat is read live to apply the patch
  // to, and a change since the proposal is a later edit the owner sees in the Mandat's history.
  retainer_update: { retainer: 'reads the Mandat the patch applies to; the patch and the reason are the payload, and a plain edit (free) only changes the terms the next period bills' },
  time_delete: { time_entry: 'a delete of an open row; nothing of it is carried forward' },
  // D236 ek-list-delete: the delete reads the order to refuse one that is not a draft or that anything refers to.
  po_delete: {
    purchase_order: 'a delete of a draft order nothing refers to; the order is read to refuse any other, and nothing of it is carried forward',
    po_line: 'a delete of the draft order\'s lines with it; nothing of them is carried forward',
  },
  set_creditor_bank_profile: { contact: CONTACT_NAME },
  files_link: { contact: 'reads the link target to check it exists' },
  attach_receipt: { contact: CONTACT_NAME },
  notifications_deliver: { contact: 'reads the entity the notice is about for its name; the notice goes to a workspace user' },
  mail_reindex: { contact: 'rebuilds the search index; it links messages to contacts by address and changes no business row' },
  // Immutable records read for their mirror or reversal.
  void_vendor_bill: { contact: 'voids a posted bill by mirroring its stored entry; the contact is read for the mirror\'s label', tax_code: 'voids a posted bill by mirroring its stored entry; the VAT legs are the posted ones, not recomputed' },
  goods_receipt_reverse: {
    // D236 Einkauf (A55 supplier returns): read only to REFUSE (receipt_has_returns) while a return stands.
    supplier_return: 'reads only whether a sent, credited or closed return of the receipt stands, to refuse the reversal; it books nothing from the return',
    goods_receipt_doc: 'reverses a POSTED receipt, which is frozen (upsert and reject refuse a posted receipt)',
    goods_receipt_doc_line: 'reverses a POSTED receipt\'s lines, which are frozen',
    item: 'reverses the stored movements at their stored costs',
    purchase_order: 'reduces the received quantities by the stored receipt quantities',
    // D236: syncPoStatus re-derives the order's status from its lines after the reduction; the one free writer
    // of po_line (po_delete) removes only a DRAFT order, which has no posted receipt to reverse.
    po_line: 'reduces the received quantities by the stored receipt quantities and re-derives the order\'s status from its lines; po_delete (free) only removes a draft order, which has no posted receipt',
  },
  inventory_adjust_reverse: { inventory_reason_code: 'mirrors a posted adjustment; the reason is read for the mirror\'s label', item: 'mirrors the stored movement at its stored cost' },
  // D236 Einkauf (A55 supplier returns): a sent return and its lines are frozen (update and cancel refuse it).
  supplier_return_reverse: {
    supplier_return: 'reverses a SENT return, which is frozen (supplier_return_update and _cancel refuse it); the free close and reopen only move its status between states this verb acts from, and a linked credit makes it refuse',
    supplier_return_line: 'reverses a SENT return\'s lines, which are frozen',
    item: 'mirrors the stored movements at their stored costs',
    goods_receipt_doc: 'read only for the answer after the write (the receipt number); the reversal books from the frozen return lines',
    goods_receipt_doc_line: 'takes back exactly the quantity the frozen return line gave the order (reopened_qty), whatever the receipt line says now',
    purchase_order: 'takes back exactly the stored reopened quantity; the order is read for its status walk and the answer',
    po_line: 'takes back exactly the stored reopened quantity',
    contact: CONTACT_NAME,
  },
  landed_cost_reverse: { item: 'mirrors the allocated movements at their stored values' },
  // D236 Einkauf (slice LC): the confirm re-reads its target receipts only to REFUSE (a reversed or unposted
  // receipt, `receipt_not_posted`; a line another voucher now holds, `already_allocated`); what it books is
  // the pinned voucher with its targets.
  landed_cost_allocate_confirm: {
    goods_receipt_doc: 'reads the target receipt only to refuse a reversed or unposted one; the targets are pinned with the voucher',
    goods_receipt_doc_line: 'reads the target receipt lines only to refuse a reversed one; the targets (quantity, value, item) are pinned with the voucher',
  },
  asset_depreciation_run_post: { asset: 'posts a run whose lines and amounts are frozen by DB triggers; the asset is read to roll its accumulated figures forward' },
  asset_depreciation_run_reverse: { asset: 'mirrors a posted run; the asset is read to roll its accumulated figures back' },
  // D241 (area 11 Anlagen): the bill capitalisation, the method change and the import re-validate at execution.
  asset_capitalise_from_bill: {
    asset_category: 'the category is named in the payload and re-read at execution: an edit under the Vorschlag changes the default accounts the new asset takes, which the approval result names; accepted, and under assets.setup_right the edit itself needs the assets.setup right',
    asset: 'read to refuse a second asset on the same bill line (bill_already_capitalised); nothing a free verb changes alters the act',
    asset_depreciation_method_setting: 'read to refuse a switched-off method (method_disabled); switching a method is itself governed',
    contact: 'the supplier of the bill is read for the asset\'s supplier field only',
  },
  asset_method_change: { asset_depreciation_method_setting: 'read to refuse a switched-off method (method_disabled); switching a method is itself governed' },
  asset_import: {
    asset_category: 'each row names its category and is re-validated at execution: an edit under the Vorschlag changes the defaults the row takes, an archived category refuses the row; accepted, as for the bill capitalisation',
    asset: 'read to refuse a number already in the register; nothing a free verb changes alters a row',
    asset_depreciation_method_setting: 'read to refuse a switched-off method (method_disabled); switching a method is itself governed',
  },
  // D241 an-ch-private-use: the post re-reads the flagged vehicles at execution (the preview shows the lines).
  asset_private_share_post: { asset: 'reads the flagged vehicles, their net cost and share at execution; the preview names the lines, and a booked month is never booked again', tax_code: 'the share is VAT included; the contained tax is split at the code\'s rate of the month, as any posting is', asset_private_share_line: 'read to skip a month a standing posting already booked', asset_private_share_reversal: 'read to free the months of a reversed posting' },
  asset_private_share_reverse: { asset_private_share_post: 'the posting row is append-only; it is read for its entry and period' },
  inventory_valuation_opening: { item: 'the opening lines carry their quantities and costs; the item is read to check it exists and is stock-tracked' },
  inventory_valuation_set_item_method: { item: 'the method is the payload; the item is read to check it exists' },
  // Deletes.
  delete_item: { item: 'a delete of an unreferenced item', document_line: 'reads references only to refuse', item_component: 'reads set component references (D00 S4a) only to refuse' },
  // D00 S5a: a bulk act reads the open documents and templates only to COUNT the lines that keep their snapshotted
  // code (an answer for the person); nothing it writes depends on them, and the selection itself is pinned.
  items_bulk_update: {
    document: 'counts the open lines that keep their snapshotted code; an answer, never a write input',
    document_line: 'counts the open lines that keep their snapshotted code; an answer, never a write input',
    recurring_schedule: 'counts the templates whose lines keep their snapshotted code; an answer, never a write input',
  },
  // D00 S6: the commit takes the stored preview by id; the preview digests every matched item and the commit
  // re-checks each one itself, refusing stale_preview on any change, so the item rows cannot move unseen.
  // D00 S4a: the set test reads the open documents, orders and templates only to refuse set_in_use; the
  // component items are re-read at execution, where the Art. 19 test refuses a set whose code no longer holds.
  item_components_set: {
    document: 'reads open documents only to refuse set_in_use',
    document_line: 'reads open lines only to refuse set_in_use',
    sales_order: 'reads open orders only to refuse set_in_use',
    so_line: 'reads open order lines only to refuse set_in_use',
    recurring_schedule: 'reads templates only to refuse set_in_use',
  },
  // Q03 (D242): the payroll accrual reads `accrual` only for whether one of its own kind and period still stands
  // (status), re-checked inside the write transaction; the accrual it posts is the one it creates itself.
  payroll_accrual_post: { accrual: 'reads only the status of a standing payroll accrual of the same kind and period, re-checked inside the write; the accrual it posts is its own' },
  items_import_commit: { item: 'each matched item is re-checked against the stored preview and refused stale_preview on any change' },
  // D00 S6: the mode is the payload; the item's stock, lots and serials are read only to refuse.
  item_set_tracking_mode: { item: 'reads the item only to refuse (its stock, lots and serials decide whether the mode may change); the mode written is the payload' },
  item_categories_delete: { item: 'reads the category\'s items only to refuse' },
  contacts_merge: {
    contact: 'the merge consumes both contacts as they are; both are named on the card and the merge is the erase act itself',
    rate_card: 'the merge reads the client cards as they stand at execution (clash 6): the duplicate\'s chain moves only when the survivor has no client card at all, open or ended, so ending a card between the card and the approval changes nothing; a card ADDED to the survivor in between keeps the duplicate\'s cards on the tombstone, and every card left behind is named in rateCardsNotMoved in the answer; the merge prices nothing and books nothing',
  },
  // D235 W5 (C01 US-C01.11): a delete reads what points at the deal only to refuse has_links.
  deals_delete: {
    deal: 'deletes the deal as it is; the delete is the erase act itself, and nothing of it is carried forward',
    task: 'reads whether a task is linked to the deal only to refuse has_links',
    document: 'reads whether a document names the deal (document.deal_id) only to refuse has_links; no document column is read for content',
    contact: 'reads the contact only to note the delete on its timeline',
  },
  // D235 W5 (C01 US-C01.19): a merge consumes both deals as they are at execution; it prices and books nothing.
  deals_merge: {
    deal: 'the merge consumes both deals as they are; both are named on the card and the merge is the erase act itself; a value it re-derives from moved lines is an estimate that posts nothing',
    task: 'moves the tasks linked to the second deal onto the survivor; their title and notes are not read',
    document: 'reads the quote ids on both link sides only to refuse two quotes, and moves document.deal_id onto the survivor; no figure or text of a document is read or changed',
    contact: 'reads the contact only to note the merge on its timeline',
    item: 'not read for a price: lines move as they are, with their own frozen prices',
    tax_code: 'not read: lines move with their codes as they are',
  },
  contacts_anonymise: {
    contact: 'blanks the contact as it is; anonymising is the erase act itself',
    document: 'blanks the contact\'s name on its documents; no figure is read',
    // D253 order addresses: the erasure blanks the addresses an order of the person carries when it runs.
    purchase_order: 'blanks the address an order was mailed to and the drop-ship text typed for the contact, and reads them only to sweep their copies; an edit before the approval changes only which address gets blanked, and no figure is read',
    sales_order: 'blanks the address an order confirmation was mailed to and counts the retained delivery addresses for the report, reading them only to sweep their copies; no figure is read',
    employee: 'counts the employee rows naming the contact only to keep the HR record and report it as retained; no employee column is changed or carried forward',
    task: 'reads the title and notes of the tasks on the contact only to redact the erased name in them; an edit before the approval changes only the text that gets redacted, and the erasure blanks what is there when it runs',
  },
  discard_payment_batch: { contact: 'a discard; nothing is paid or transmitted' },
  discard_testmandant: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE, workspace: 'deletes the trial workspace; nothing of its identity is carried forward' },
  // Migration lifecycle.
  migration_abandon_plan: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE },
  migration_close_plan: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE, migration_control_total: MIGRATION_STATE },
  migration_rollback_step: { migration_plan: MIGRATION_STATE, migration_step: MIGRATION_STATE },
  migration_record_approval: {
    migration_plan: 'the approval binds the check hash in the payload; a commit refuses unless the step still checks to exactly that hash',
    migration_step: 'the approval binds the check hash in the payload; a commit refuses unless the step still checks to exactly that hash',
  },
  migration_waive_control: { migration_control_total: 'the waiver and its reason are the payload; the control is read to record it' },
  go_productive: {
    migration_plan: MIGRATION_STATE,
    migration_step: MIGRATION_STATE,
    workspace: 'promotes the trial workspace into the books; the identity stays the workspace\'s own and is not printed by the promotion',
  },
  import_open_items: {
    contact: 'the items carry their contact ids; the contact is read only to check role and existence (contact_unmapped otherwise)',
    document: 'reads existing documents only for the duplicate-number check',
    document_line: 'reads existing lines only for the duplicate check',
    tax_code: 'the items carry their resolved tax as stored values (P6); the code is read to check it exists',
    migration_plan: MIGRATION_STATE,
  },
  // D167: the generation-11 data migration reads `tax_code` when the new data root's store opens.
  // D234 W1: the generation-25 data migration (pinRetainerAutoGenerateOff) reads `retainer` for the active
  // Mandate when the new data root's store opens. The copy itself is generic: retainer, retainer_run and
  // retainer_time_settlement carry workspace_id, so portability.ts copies and resets them like their siblings.
  // D236: the generation-29 data step (poD236Migrate.ts) backfills purchase_order and po_line when the new data
  // root's store opens.
  env_copy: { portal_grant: ENV, workspace: ENV, tax_code: ENV, document: ENV, sales_order: ENV, retainer: ENV, time_entry: ENV, purchase_order: ENV },
  env_reset: { workspace: ENV, tax_code: ENV, document: ENV, sales_order: ENV, retainer: ENV, time_entry: ENV, purchase_order: ENV },
  // D235 W0/W1: the order an invoice was made from. The issue guard reads the order lines its own links name and
  // can only refuse (exceeds_order, order_line_differs); the order row is read to name it (originOrder,
  // invoicedOrderId) and to re-derive its status. Nothing the invoice books, prints or sends comes from it: the
  // order's texts and Zahlungsfrist were frozen on the document when the draft was made (pinned with it).
  issue_invoice: { so_line: ORDER_OF_INVOICE, sales_order: ORDER_OF_INVOICE },
  send_invoice: { so_line: ORDER_OF_INVOICE, sales_order: ORDER_OF_INVOICE },
  // D235 W0/W1: a note's order's linked documents are read only to re-derive the order status and, for a
  // reversal, to refuse already_invoiced; what the note ships or takes back is its pinned lines.
  delivery_note_issue: { document: ORDER_DOCUMENTS, document_line: ORDER_DOCUMENTS },
  delivery_note_reverse: {
    document: ORDER_DOCUMENTS,
    document_line: ORDER_DOCUMENTS,
    // D01 §11 (round 3): the reversal reads COMMITTED counts only, and only to refuse counted_since_issue. A
    // committed session and its lines are immutable: every free count, recount or cancel refuses a session that
    // is no longer open, so no free verb changes what is read.
    stocktake_line: COMMITTED_COUNT_GUARD,
    cycle_count_session: COMMITTED_COUNT_GUARD,
    cycle_count_line: COMMITTED_COUNT_GUARD,
  },
  // D235 W4 (US-D03.35): a hold or a release writes only the order's hold flag and reason; its Lieferscheine and linked
  // documents are read only to answer the order view, never to decide what is written.
  sales_order_hold: { delivery_note: ORDER_VIEW_ONLY, document: ORDER_VIEW_ONLY },
  sales_order_release: { delivery_note: ORDER_VIEW_ONLY, document: ORDER_VIEW_ONLY },
  // D167: a standard stores its MWST code by value and prices nothing; the code is read only to refuse
  // one that does not exist or is archived, so a free change can only make the act refuse.
  set_bank_standard: { tax_code: 'read only to check the code exists and is active; the standard stores the code by value and computes no tax' },
};

// --- the snapshot ----------------------------------------------------------------------------------

/** The key figures the card shows for the primary record, frozen at proposal. */
export interface VorschlagFigures {
  readonly record: PinRecordKind;
  /** The record's number, or null. */
  readonly number: string | null;
  /** True when the record carries a number once issued and has none yet: the card says "draft". */
  readonly numberPending: boolean;
  readonly counterparty: string | null;
  /** The email(s) a send goes to (R2-B1: the card shows the recipient). */
  readonly recipient: string | null;
  readonly amountMinor: number | null;
  readonly amountBasis: 'net' | 'amount' | null;
  readonly currency: string | null;
  /** The VAT the act computes and the gross it books, when the record has a VAT figure. */
  readonly taxMinor: number | null;
  readonly grossMinor: number | null;
  readonly lineCount: number | null;
}

/** The pin stored with a drafted action. */
export interface VorschlagPin {
  readonly digest: string;
  readonly figures: VorschlagFigures | null;
}

interface DepSnapshot {
  readonly table: string;
  readonly keys: readonly string[];
  readonly rows: readonly Row[];
  readonly deps: readonly DepSnapshot[];
}

interface RecordSnapshot {
  readonly row: Row | null;
  readonly children: readonly (readonly Row[])[];
  readonly deps: readonly DepSnapshot[];
}

/** Canonical JSON: object keys sorted at every level, so the digest never depends on key order. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.keys(value as Row)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Row)[key])}`);
  return `{${entries.join(',')}}`;
}

/** Every `field` of the objects in a JSON array stored in `raw` (nothing when it is not one). */
function jsonArrayField(raw: unknown, field: string): unknown[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((e) => (e !== null && typeof e === 'object' ? (e as Row)[field] : undefined)) : [];
  } catch {
    return [];
  }
}

function keysFrom(source: KeySource, rows: readonly Row[], children: Readonly<Record<string, readonly Row[]>>): string[] {
  const values =
    'row' in source
      ? rows.map((r) => r[source.row])
      : 'json' in source
        ? rows.flatMap((r) => jsonArrayField(r[source.json], source.field))
        : (children[source.child] ?? []).map((r) => r[source.column]);
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))].sort();
}

function snapshotDep(ctx: WorkspaceContext, dep: DepSpec, keys: readonly string[]): DepSnapshot {
  if (dep.self === true) {
    const row = ctx.store.db.prepare(`SELECT ${dep.columns.join(', ')} FROM ${dep.table} WHERE id = ?`).get(ctx.workspaceId) as Row | undefined;
    return { table: dep.table, keys: [ctx.workspaceId], rows: row === undefined ? [] : [row], deps: [] };
  }
  if (keys.length === 0) return { table: dep.table, keys, rows: [], deps: [] };
  // §H-TENANT: every dependency read is inside the workspace.
  const rows = (
    ctx.store.db
      .prepare(`SELECT ${dep.columns.join(', ')} FROM ${dep.table} WHERE workspace_id = ? AND ${dep.key} IN (${keys.map(() => '?').join(', ')})`)
      .all(ctx.workspaceId, ...keys) as Row[]
  ).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
  const nested = (dep.deps ?? []).map((d) => snapshotDep(ctx, d, keysFrom(d.from, rows, {})));
  return { table: dep.table, keys, rows, deps: nested };
}

/** The lines of a child table, its content columns in a stable order. */
function childLines(ctx: WorkspaceContext, child: ChildSpec, id: string): Row[] {
  return ctx.store.db
    .prepare(`SELECT ${child.columns.join(', ')} FROM ${child.table} WHERE workspace_id = ? AND ${child.fk} = ? ORDER BY ${child.order}, id`)
    .all(ctx.workspaceId, id) as Row[];
}

function snapshotRecord(ctx: WorkspaceContext, spec: RecordSpec, id: string): RecordSnapshot {
  const idColumn = spec.idColumn ?? 'id';
  if (spec.derive !== undefined) return { row: { derived: spec.derive(ctx, id) }, children: [], deps: [] };
  if (spec.settings !== undefined) {
    // D252: the value in force of each key, in the listed order. `getSetting` reads the workspace's own row
    // (§H-TENANT), so the id is always this workspace, and throws on a key the registry does not know (D252 critic F4).
    const values = spec.settings.map((key) => ({ key, value: getSetting(ctx, key) }));
    return { row: { settings: values }, children: [], deps: [] };
  }
  if (spec.self === true) {
    const row = ctx.store.db.prepare(`SELECT ${spec.columns.join(', ')} FROM ${spec.table} WHERE id = ?`).get(ctx.workspaceId) as Row | undefined;
    return { row: row ?? null, children: [], deps: [] };
  }
  if (spec.many === true) {
    // Every row under the key, in a stable order: a version inserted after the proposal changes it.
    const rows = (
      ctx.store.db
        .prepare(`SELECT ${spec.columns.join(', ')} FROM ${spec.table} WHERE workspace_id = ? AND ${idColumn} = ?${spec.where !== undefined ? ` AND (${spec.where.sql})` : ''}`)
        .all(ctx.workspaceId, id, ...(spec.where?.params ?? [])) as Row[]
    ).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1));
    return { row: { rows }, children: [], deps: [] };
  }
  // §H-TENANT: the workspace is part of every read, so a foreign id reads as absent.
  const row =
    (ctx.store.db
      .prepare(`SELECT ${spec.columns.join(', ')}, id, workspace_id FROM ${spec.table} WHERE workspace_id = ? AND ${idColumn} = ?`)
      .get(ctx.workspaceId, id) as Row | undefined) ?? null;
  if (row === null) return { row: null, children: [], deps: [] };
  const content = spec.normalize === undefined ? row : spec.normalize(ctx, row);
  const byTable: Record<string, readonly Row[]> = {};
  const children = (spec.children ?? []).map((child) => {
    const lines = childLines(ctx, child, id);
    byTable[child.table] = lines;
    return child.normalize === undefined ? lines : child.normalize(ctx, row, lines);
  });
  const deps = (spec.deps ?? []).map((d) => snapshotDep(ctx, d, keysFrom(d.from, [row], byTable)));
  return { row: content, children, deps };
}

function idsOf(value: unknown): string[] {
  if (typeof value === 'string' && value.length > 0) return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return [];
}

/** The values a path names in the input: `a`, `a[]`, `a.b`, `a.b[].c` (every element of an array). */
function valuesAt(payload: unknown, path: string): unknown[] {
  let current: unknown[] = [payload];
  for (const raw of path.split('.')) {
    const each = raw.endsWith('[]');
    const key = each ? raw.slice(0, -2) : raw;
    const next: unknown[] = [];
    for (const node of current) {
      if (node === null || typeof node !== 'object') continue;
      const v = (node as Row)[key];
      if (each) {
        if (Array.isArray(v)) next.push(...(v as unknown[]));
      } else if (v !== undefined) next.push(v);
    }
    current = next;
  }
  return current;
}

/** The ids a pin field names in this payload (the workspace itself for a workspace-level record). */
function fieldIds(ctx: WorkspaceContext, f: PinField, payload: Readonly<Record<string, unknown>>): string[] {
  if (f.workspace === true) return [ctx.workspaceId];
  if (f.field === undefined) return [];
  return [...new Set(valuesAt(payload, f.field).flatMap(idsOf))].sort();
}

/** The fields of `verb` this payload actually pins (present, and not overridden by an `unless` field). */
function activeFields(ctx: WorkspaceContext, verb: string, payload: Readonly<Record<string, unknown>>): PinField[] {
  return (PIN_FOR_VERB[verb] ?? []).filter(
    (f) =>
      fieldIds(ctx, f, payload).length > 0 &&
      (f.unless === undefined || payload[f.unless] === undefined) &&
      (f.alongside === undefined || idsOf(payload[f.alongside]).length > 0) &&
      (f.when === undefined || f.when(ctx, payload)),
  );
}

function figuresOf(ctx: WorkspaceContext, kind: PinRecordKind, snapshot: RecordSnapshot, id: string): VorschlagFigures | null {
  const spec: RecordSpec = PIN_RECORDS[kind];
  const f = spec.figures ?? {};
  if (snapshot.row === null) return null;
  const extra = new Set<string>();
  if (f.number !== undefined) extra.add(f.number);
  if (f.vatColumns !== undefined) {
    extra.add(f.vatColumns.tax);
    extra.add(f.vatColumns.gross);
  }
  const row: Row =
    extra.size === 0
      ? snapshot.row
      : {
          ...snapshot.row,
          ...(ctx.store.db
            .prepare(`SELECT ${[...extra].join(', ')} FROM ${spec.table} WHERE workspace_id = ? AND ${spec.idColumn ?? 'id'} = ?`)
            .get(ctx.workspaceId, id) as Row),
        };
  const lines = snapshot.children[0] ?? [];
  const firstChild = spec.children?.[0];
  const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  // The counterparty and the recipient, from the contacts the pin itself read.
  let counterparty: string | null = null;
  let recipient: string | null = null;
  if (f.contact !== undefined) {
    const contactIds = keysFrom(f.contact, [row], firstChild === undefined ? {} : { [firstChild.table]: lines });
    if (contactIds.length > 0) {
      const contacts = ctx.store.db
        .prepare(`SELECT id, name, email FROM contact WHERE workspace_id = ? AND id IN (${contactIds.map(() => '?').join(', ')}) ORDER BY id`)
        .all(ctx.workspaceId, ...contactIds) as { id: string; name: string | null; email: string | null }[];
      const names = contacts.map((c) => text(c.name)).filter((n): n is string => n !== null);
      const emails = [...new Set(contacts.map((c) => text(c.email)).filter((e): e is string => e !== null))];
      counterparty = names.length === 0 ? null : names.length === 1 ? (names[0] as string) : `${names[0] as string} +${names.length - 1}`;
      recipient = emails.length === 0 ? null : emails.length <= 3 ? emails.join(', ') : `${emails.slice(0, 3).join(', ')} +${emails.length - 3}`;
    }
  }

  let amountMinor: number | null = null;
  if (f.amount !== undefined) {
    const column = f.amount.column;
    if (f.amount.from === 'row') amountMinor = num(row[column]);
    else if (lines.length > 0) amountMinor = lines.reduce((sum, l) => sum + (num(l[column]) ?? 0), 0);
  }
  let currency: string | null = null;
  if (f.currency !== undefined) {
    if ('fixed' in f.currency) currency = f.currency.fixed;
    else if (f.currency.from === 'row') currency = text(row[f.currency.column]);
    else currency = text(lines[0]?.[f.currency.column]);
  }

  // R2 (critic note): VAT and gross beside the net. For a document, computed per line through the
  // same `computeLineTax` the issue path calls, at the rate the pinned tax-code rows give.
  let taxMinor: number | null = null;
  let grossMinor: number | null = null;
  if (f.vatPreview !== undefined && amountMinor !== null) {
    let tax = 0;
    let known = true;
    for (const line of lines) {
      if (f.vatPreview.skipWhen !== undefined && num(line[f.vatPreview.skipWhen]) === 1) continue;
      const code = text(line[f.vatPreview.taxCode]);
      const amount = num(line[f.vatPreview.amount]);
      if (code === null || amount === null) continue;
      // D164: the one rule (`lineSupplyDate`): the line's own date, else the record's, else none.
      const docDate = f.vatPreview.documentSupplyDate !== undefined ? text(row[f.vatPreview.documentSupplyDate]) : null;
      const lineDate = text(line[f.vatPreview.supplyDate]) ?? docDate;
      const computed = computeLineTax(ctx, { amountMinor: amount, amountIsGross: false, taxCode: code, supplyDate: lineDate });
      if (!computed.ok || typeof computed.taxMinor !== 'number') {
        known = false;
        break;
      }
      tax += computed.taxMinor;
    }
    if (known) {
      taxMinor = tax;
      grossMinor = amountMinor + tax;
    }
  } else if (f.vatColumns !== undefined) {
    taxMinor = num(row[f.vatColumns.tax]);
    grossMinor = num(row[f.vatColumns.gross]);
  }

  return {
    record: kind,
    number: f.number !== undefined ? text(row[f.number]) : null,
    numberPending: f.number !== undefined && text(row[f.number]) === null,
    counterparty,
    recipient,
    amountMinor,
    amountBasis: amountMinor !== null && f.amount !== undefined ? f.amount.basis : null,
    currency: amountMinor !== null ? (currency ?? 'CHF') : currency,
    taxMinor,
    grossMinor,
    lineCount: f.countLines === true ? lines.length : null,
  };
}

function emptyFigures(record: PinRecordKind): VorschlagFigures {
  return {
    record,
    number: null,
    numberPending: false,
    counterparty: null,
    recipient: null,
    amountMinor: null,
    amountBasis: null,
    currency: null,
    taxMinor: null,
    grossMinor: null,
    lineCount: null,
  };
}

/**
 * The pin for a call: undefined when the verb is not in the table, or when its input names none of
 * the pinned records (an optional field left out). The digest covers every named record and every
 * row it reads live; the figures are the primary (first named) record's.
 */
export function pinFor(ctx: WorkspaceContext, verb: string, payload: Readonly<Record<string, unknown>>): VorschlagPin | undefined {
  const fields = activeFields(ctx, verb, payload);
  if (fields.length === 0) return undefined;
  const parts: unknown[] = [];
  let figures: VorschlagFigures | null = null;
  let figuresTaken = false;
  for (const f of fields) {
    const { record } = f;
    const field = f.field ?? 'workspace';
    const ids = fieldIds(ctx, f, payload);
    const spec: RecordSpec = PIN_RECORDS[record];
    const snapshots = ids.map((id) => ({ id, snapshot: snapshotRecord(ctx, spec, id) }));
    for (const { id, snapshot } of snapshots) parts.push({ field, record, id, snapshot });
    if (!figuresTaken) {
      figuresTaken = true;
      const only = snapshots.length === 1 ? snapshots[0] : undefined;
      figures =
        spec.many === true
          ? emptyFigures(record)
          : only !== undefined
            ? figuresOf(ctx, record, only.snapshot, only.id)
            : { ...emptyFigures(record), lineCount: ids.length };
    }
  }
  const digest = createHash('sha256').update(canonical({ verb, parts })).digest('hex');
  return { digest, figures };
}

/** Every table a verb's pin covers (records, lines and live dependencies), for the structural test. */
export function pinnedTablesFor(verb: string): Set<string> {
  const tables = new Set<string>();
  const addDep = (dep: DepSpec): void => {
    tables.add(dep.table);
    for (const d of dep.deps ?? []) addDep(d);
  };
  for (const { record } of PIN_FOR_VERB[verb] ?? []) {
    const spec: RecordSpec = PIN_RECORDS[record];
    tables.add(spec.table);
    for (const c of spec.children ?? []) tables.add(c.table);
    for (const d of spec.deps ?? []) addDep(d);
  }
  return tables;
}

/**
 * The columns a verb's pin digests, per table (the record, its children and every dependency, with the
 * key columns that select the rows). The column census in the suite holds every column an approved act
 * reads of a pinned table to this set or to a named reason in `UNPINNED_COLUMNS`.
 */
export function pinnedColumnsFor(verb: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (table: string, columns: readonly string[]): void => {
    const set = out.get(table) ?? new Set<string>();
    for (const c of columns) set.add(c);
    out.set(table, set);
  };
  const addDep = (dep: DepSpec): void => {
    add(dep.table, [...dep.columns, dep.key]);
    for (const d of dep.deps ?? []) addDep(d);
  };
  for (const { record } of PIN_FOR_VERB[verb] ?? []) {
    const spec: RecordSpec = PIN_RECORDS[record];
    add(spec.table, [...spec.columns, spec.idColumn ?? 'id']);
    for (const c of spec.children ?? []) add(c.table, [...c.columns, c.fk, c.order]);
    for (const d of spec.deps ?? []) addDep(d);
  }
  return out;
}

/** Every table any pin reads, with the columns, for the schema test. */
export function pinReadShapes(): { table: string; columns: readonly string[]; self?: true }[] {
  const out: { table: string; columns: readonly string[]; self?: true }[] = [];
  const addDep = (dep: DepSpec): void => {
    out.push({ table: dep.table, columns: [...dep.columns, dep.key], ...(dep.self === true ? { self: true as const } : {}) });
    for (const d of dep.deps ?? []) addDep(d);
  };
  for (const spec of Object.values(PIN_RECORDS) as RecordSpec[]) {
    out.push({ table: spec.table, columns: [...spec.columns, spec.idColumn ?? 'id'], ...(spec.self === true ? { self: true as const } : {}) });
    for (const c of spec.children ?? []) out.push({ table: c.table, columns: [...c.columns, c.fk, c.order] });
    for (const d of spec.deps ?? []) addDep(d);
  }
  return out;
}

/** The refusal sentence, in both languages the product speaks (EN and de-CH, `du`). */
export const VORSCHLAG_STALE_MESSAGE = {
  en: 'The record behind this proposal changed after the agent made it, so nothing ran. Ask the agent to propose it again; a proposal with other arguments takes a new idempotency key.',
  'de-CH':
    'Die Daten hinter diesem Vorschlag haben sich geändert, nachdem der Agent ihn gemacht hat. Darum wurde nichts ausgeführt. Bitte den Agenten, ihn neu vorzuschlagen; ein Vorschlag mit anderen Angaben braucht einen neuen Idempotenz-Schlüssel.',
} as const;
