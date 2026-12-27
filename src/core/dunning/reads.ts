/**
 * A15's read models (Pattern P5): the run history, one run in full, and the shared row-to-view
 * mapping every write verb answers with, so a propose, an issue and a get all describe a run in
 * exactly one shape.
 *
 * Machine surfaces stay locale-neutral (P11): integer Rappen, ISO currency codes, ISO dates. The
 * Studio formats; nothing here does.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, requireString } from '../ledger/inputGuards.js';
import { applySavedView } from '../customization/views.js';
import { listOpenItems } from '../debtors/index.js';
import type { OpenItem } from '../debtors/index.js';
import { letterTextOf } from './letterText.js';
import { runEditView } from './runEditLog.js';
import { agreedLaterThan, dueExtensions } from '../debtors/dueDay.js';
import { invoicesEverOnRun } from '../debtors/caseSubjects.js';
import { caseWords } from '../debtors/caseWords.js';
import { besideTheRun, waitingLettersOf } from './notReminded.js';
import { splitHeldBack } from './heldBack.js';
import { DUNNING_RUN_STATUSES } from './config.js';
import { askOf, creditMarks, readCreditMarks, readNetCreditsOverride, runNetCreditsOf } from './credit.js';
import type { DunningCreditMark } from './credit.js';
import { issueCheck, principalOf } from './issueCheck.js';
import { resolveContactRef } from '../sales/contact.js';
import { dayInZone, workZone } from '../time/day.js';
// D252 critic F5: the letter date and the fee chain live in leaves (`./interest.ts`, `./feeChain.ts`), the one source the
// content pin of an agent proposal reads too; re-exported here for this module's callers.
import { addDaysIso, letterDateOf, REFREEZE_WITHOUT_FEE_REDATED_ACTION } from './interest.js';
import { feeReversalAsOf, feeReversalOf } from './feeChain.js';
export { addDaysIso, letterDateOf, REFREEZE_WITHOUT_FEE_REDATED_ACTION } from './interest.js';
export { feePostingChain, feeReversalOf } from './feeChain.js';
import { documentContactOf, erasedRecordRefusal, isContactErased } from '../sales/erasure.js';

// --- THE shared "is this booked fee LIVE" predicate (critic C1/C2 on A14's dunning_fee target) -----

/** One booked, LIVE Mahngebühr, as `liveDunningFeeItemsAsOf` / `readLiveDunningFeeItem` answer it. */
export interface LiveDunningFeeItem {
  id: string;
  documentId: string;
  debtorId: string;
  number: string | null;
  dueDate: string | null;
  level: number;
  feeMinor: number;
}

interface LiveDunningFeeItemRow {
  id: string;
  document_id: string;
  debtor_id: string;
  number: string | null;
  due_date: string | null;
  level: number;
  fee_minor: number;
  fee_entry_id: string;
}

/**
 * The SQL both queries below run, as ONE string, so the singular and the plural read can never
 * diverge in which fee they call live. This is the exact repair the A14 dunning-fee critic named
 * (`docs/critique/a14-fee-critic.md` C1/C2): `readTarget` (A14's settlement planner) used to decide
 * a fee was live from `fee_booked = 1` alone, while A16's `dunningFeesAsOf` also required the RUN
 * issued or sent, the fee ENTRY posted, and no posted reversal of it dated on or before `asOf`.
 * `fee_booked` is A15's own attribution flag (`src/core/dunning/schema.ts`): it is set once at
 * issue and NEVER rewritten by a later `reverse_entry` on the fee, so a reversed fee still read
 * `fee_booked = 1` and the allocator, alone among every reader of this state, believed it. A payment
 * against it then previewed `openMinor: <fee>, resultingStatus: 'settled'` and posted a 1100 credit
 * nothing on the ledger backs.
 *
 * A fee is LIVE when: `fee_booked = 1`, its run reached `issued` or `sent`, its fee entry is posted
 * on or before `asOf`, and no posted reversal of that entry is dated on or before `asOf`. The
 * reversal clause is the same one `receivableDocuments` in `src/core/debtors/openItems.ts` applies
 * to a document's own posted entry: once reversed, the claim is gone, and it is gone from the date
 * the reversal is itself dated, never retroactively.
 */
const LIVE_DUNNING_FEE_ITEM_SELECT = `
  SELECT i.id, i.document_id, i.debtor_id, i.number, i.due_date, i.level, i.fee_minor, r.fee_entry_id
    FROM dunning_item i
    JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
    JOIN journal_entry e ON e.id = r.fee_entry_id AND e.workspace_id = r.workspace_id
   WHERE i.workspace_id = ? AND i.fee_booked = 1
     AND r.status IN ('issued', 'sent')
     AND e.status = 'posted' AND e.date <= ?
`;

/**
 * D169 critic L1: the reversal clause is the CHAIN, not one hop. A book written before D169 may hold
 * the fee entry F raw-reversed (R1) and R1 raw-reversed (R2): the ledger carries the fee again, and the
 * one-hop `NOT EXISTS` used to drop it from the Debitorenbuch anyway. The fee stands as of `asOf` iff
 * the chain of posted reversals DATED ON OR BEFORE `asOf` is even, the same walk `feePostingChain`
 * makes (§H-TENANT on every hop; the bound is a guard).
 */
function feeStandsAsOf(ctx: WorkspaceContext, feeEntryId: string, asOf: string): boolean {
  let last = feeEntryId;
  let links = 0;
  for (let hops = 0; hops < 16; hops += 1) {
    const next = ctx.store.db
      .prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' AND date <= ? ORDER BY rowid LIMIT 1")
      .get(ctx.workspaceId, last, asOf) as { id: string } | undefined;
    if (next === undefined) break;
    last = next.id;
    links += 1;
  }
  return links % 2 === 0;
}

function toLiveDunningFeeItem(row: LiveDunningFeeItemRow): LiveDunningFeeItem {
  return {
    id: row.id,
    documentId: row.document_id,
    debtorId: row.debtor_id,
    number: row.number,
    dueDate: row.due_date,
    level: row.level,
    feeMinor: row.fee_minor,
  };
}

/** Every LIVE booked fee in the workspace as of `asOf` (A16's `dunningFeesAsOf` groups these). */
export function liveDunningFeeItemsAsOf(ctx: WorkspaceContext, asOf: string): LiveDunningFeeItem[] {
  const rows = ctx.store.db
    .prepare(LIVE_DUNNING_FEE_ITEM_SELECT)
    .all(ctx.workspaceId, asOf) as LiveDunningFeeItemRow[];
  return rows.filter((r) => feeStandsAsOf(ctx, r.fee_entry_id, asOf)).map(toLiveDunningFeeItem);
}

/** One fee by its `dunning_item` id, live as of `asOf`, or undefined (not found, or not live). */
export function readLiveDunningFeeItem(
  ctx: WorkspaceContext,
  itemId: string,
  asOf: string,
): LiveDunningFeeItem | undefined {
  const row = ctx.store.db
    .prepare(`${LIVE_DUNNING_FEE_ITEM_SELECT} AND i.id = ?`)
    .get(ctx.workspaceId, asOf, itemId) as LiveDunningFeeItemRow | undefined;
  return row === undefined || !feeStandsAsOf(ctx, row.fee_entry_id, asOf) ? undefined : toLiveDunningFeeItem(row);
}

/**
 * A booked Mahngebühr's human-recognisable label: the invoice it rides plus its escalation level,
 * because the SAME invoice can carry more than one booked fee (a level-1 and a level-2 Mahngebühr
 * are two distinct `dunning_item` rows) and the invoice number alone would not tell them apart.
 * Shared by A14's `readTarget` (what a settlement plan shows), `mapAllocation` (what a posted
 * allocation shows), and A16's orphan-settlement row (critic N6: a reader must be able to tell a
 * written-off Mahngebühr from an ordinary overpayment), so none of the three ever drift into a
 * different label for the same fee.
 */
export function dunningFeeLabel(invoiceNumber: string | null, level: number): string {
  return invoiceNumber === null ? `Mahngebühr Stufe ${level}` : `${invoiceNumber} Mahngebühr Stufe ${level}`;
}

export interface RunRow {
  id: string;
  workspace_id: string;
  run_date: string;
  status: string;
  fee_entry_id: string | null;
  fee_skipped_reason: string | null;
  created_by: string;
  created_at: string;
  issued_at: string | null;
  sent_at: string | null;
}

export interface ItemRow {
  id: string;
  workspace_id: string;
  run_id: string;
  document_id: string;
  debtor_id: string;
  level: number;
  currency: string;
  overdue_minor: number;
  fee_minor: number;
  fee_booked: number;
  principal_minor: number;
  demanded_fee_minor: number;
  days_overdue: number;
  due_date: string | null;
  number: string | null;
  interest_minor: number | null;
  sent_at: string | null;
  send_error: string | null;
  /** D233 (US-A15.8): the payment window frozen at issue; NULL on a row issued before P2. */
  deadline_days: number | null;
  /** D233 (US-A15.9): the first day the Verzugszins counts, frozen at issue; NULL when no note runs. */
  interest_from: string | null;
  /** D233 (US-A15.9): the days counted, from `interest_from` to the letter date, both inclusive. */
  interest_days: number | null;
  /** D233 (US-A15.7): the debtor's party snapshot JSON, frozen at issue; NULL before P2 or on a proposal. */
  party_snapshot: string | null;
  /**
   * D251: the account this item's reminder asks to be paid into and the mode it was issued under, frozen at issue
   * where D251 decides it (`ReminderAccount` in `./pdf.ts`). NULL on every other item and on a run issued before.
   */
  reminder_account?: string | null;
  /** D344 (US-A15.33): the text a person added to this customer's letter before the issue; NULL for none. */
  letter_text: string | null;
  /** D344 (US-A16.22): the day this letter was taken back before it left, or null. */
  taken_back_on: string | null;
}

/**
 * D233 (US-A15.7, decision 2, no setting): the party blocks a reminder was issued with, frozen per debtor in
 * the issue transaction. A reprint renders these, never today's rows, so the letter is the letter mailed
 * and its QR reference still pays to the account it was made for (a QRR works only with its QR-IBAN).
 */
export interface PartySnapshot {
  v: 1;
  creditor: {
    name: string;
    street: string | null;
    buildingNo: string | null;
    postalCode: string;
    town: string;
    country: string;
  };
  creditorIban: string | null;
  debtor: {
    name: string;
    street: string | null;
    buildingNo: string | null;
    postalCode: string;
    town: string;
    country: string;
  };
  /**
   * The debtor's email AT ISSUE, a record only: `send_dunning_run` mails the live `contact.email`, never this
   * (a corrected address must reach the debtor). `get_dunning_pdf` reports it beside the letter.
   */
  debtorEmail: string | null;
  /** The debtor's language at issue (`contact.lang`, else de-CH): the letter's locale (US-A15.12). */
  locale: string;
}

/** Parse a stored snapshot, or null when the row has none (issued before P2, or still proposed). */
export function parsePartySnapshot(raw: string | null | undefined): PartySnapshot | null {
  if (raw === null || raw === undefined || raw.length === 0) return null;
  const parsed = JSON.parse(raw) as PartySnapshot;
  return parsed.v === 1 ? parsed : null;
}

/**
 * The document that makes a reminder letter an erased debtor's retained record, or null. The debtor of the
 * run (followed along its merge chain) or the current contact of any invoice it names: either one erased is
 * the fact (`isContactErased`, the S1a leaf). Shared by the letter and the run view.
 */
export function erasedDebtorDocument(ctx: WorkspaceContext, debtorId: string, items: readonly Pick<ItemRow, 'document_id'>[]): string | null {
  const first = items[0];
  if (first === undefined) return null;
  if (isContactErased(ctx, debtorId)) return first.document_id;
  for (const i of items) {
    if (isContactErased(ctx, documentContactOf(ctx, i.document_id))) return i.document_id;
  }
  return null;
}

/** One run row, §H-TENANT scoped, or undefined. */
export function readRun(ctx: WorkspaceContext, runId: string): RunRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM dunning_run WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, runId) as RunRow | undefined;
}

// --- The settlement re-validation, shared by the SEND path and the MANUAL/DOWNLOAD read path ------
//
// K-31/K-32. A letter that names an invoice which changed since the run was issued must NEVER be
// mailed as issued: it asserts, under that invoice's own number and QRR reference, a demand that is
// no longer true. Two facts made the old guard toothless:
//   - it lived ONLY on `sendDunningRun`, which returns `needs_email_config` before it is reached
//     when no relay is wired, and no relay is wired in the MIT core: the guard was dead code and the
//     Studio's manual PDF download (the only working send path) named settled invoices unwarned;
//   - it fired only on a FULLY settled invoice, so a partial payment since issue sailed through, and
//     it labelled paid, cancelled and credited invoices alike 'settled_since_issue', overstating a
//     partial payment or a cancellation as a settlement.
//
// This function is the ONE source of truth for both. It reads A16's OWN `listOpenItems` derivation
// (never a fork; the propose/issue path reads the same one) and names the cause distinctly. D73 is
// untouched throughout: nothing here rewrites the frozen `dunning_item` rows or the letter; a changed
// letter loses its TRANSPORT (or is marked for the operator's eyes), never its record.

/**
 * The distinct cause an issued letter's named invoice changed since issue (K-31 f2). `fee_reversed`
 * (D169) is the one cause that is not the invoice's own: the run's Mahngebühr was reversed while the
 * frozen letter still demands it, so mailing it would demand a fee the ledger no longer carries.
 * Since D174 an unsent letter is re-frozen without the fee (by `dunning_fee_reverse`, or lazily by
 * send for a pre-D169 raw Storno), so this cause remains only for a letter that cannot be re-frozen:
 * one whose debtor group is `dispatching` (outcome unknown, so treated as sent and never rewritten).
 */
/** D174: the audit action that records one item's re-freeze without the reversed fee. */
export const REFREEZE_WITHOUT_FEE_ACTION = 'refreeze_without_fee';

/**
 * `more_time` (D344, US-A16.22): the customer has more time than this letter names, and it has not left (or was taken
 * back). `held_back` (US-A16.23): not sent yet, and `dunning.held_back` leaves its invoice out now.
 */
export type DunningItemChange = 'paid' | 'partially_paid' | 'cancelled' | 'credited' | 'fee_reversed' | 'more_time' | 'held_back';

/** True when the document's own posted entry has a posted reversal dated on or before asOf (A10
 *  cancellation, §H-AUDIT: never a delete), or a migrated document carries status='cancelled'. This
 *  is the same reversal clause `receivableDocuments` (A16) applies to drop a cancelled invoice. */
function documentCancelledAsOf(ctx: WorkspaceContext, documentId: string, asOf: string): boolean {
  const row = ctx.store.db
    .prepare(
      `SELECT CASE
                WHEN d.origin = 'migrated' THEN (CASE WHEN d.status = 'cancelled' THEN 1 ELSE 0 END)
                WHEN d.posted_entry_id IS NOT NULL AND EXISTS (
                       SELECT 1 FROM journal_entry r
                        WHERE r.workspace_id = d.workspace_id
                          AND r.reverses_entry_id = d.posted_entry_id
                          AND r.status = 'posted' AND r.date <= ?)
                THEN 1 ELSE 0 END AS cancelled
         FROM document d
        WHERE d.workspace_id = ? AND d.id = ?`,
    )
    .get(asOf, ctx.workspaceId, documentId) as { cancelled: number } | undefined;
  return row !== undefined && row.cancelled === 1;
}

/** The face amount of payment allocations against a document, in force as of asOf (a reversed
 *  payment drops out from its reversal's date). Used only for a document that has left the open-item
 *  set entirely (a full payment), where its row can no longer report its own `paidMinor`. */
function documentPaidFaceAsOf(ctx: WorkspaceContext, documentId: string, asOf: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.amount_minor + a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor), 0) AS face
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = ?
        WHERE a.workspace_id = ? AND a.target_kind = 'document' AND a.target_id = ?
          AND p.date <= ?
          AND (p.reversal_entry_id IS NULL
               OR (SELECT e.date FROM journal_entry e WHERE e.id = p.reversal_entry_id) > ?)`,
    )
    .get(ctx.workspaceId, ctx.workspaceId, documentId, asOf, asOf) as { face: number };
  return row.face;
}

/**
 * Classify one named invoice against its issue-time snapshot, as of asOf, or null when it is
 * unchanged (still fully demandable, so the letter is honest to send).
 *
 * The issued principal is the frozen `principal_minor`; a row issued before that column existed
 * reads the ALTER default 0, so it falls back to `overdue_minor` (the S2 fallback the renderer uses).
 */
function classifyItemChange(
  ctx: WorkspaceContext,
  item: Pick<ItemRow, 'document_id' | 'principal_minor' | 'overdue_minor'>,
  openByDoc: ReadonlyMap<string, OpenItem>,
  asOf: string,
): DunningItemChange | null {
  const issuedPrincipal = item.principal_minor > 0 ? item.principal_minor : item.overdue_minor;
  // Cancelled is decided FIRST: a cancelled invoice has left the receivable set, so it would
  // otherwise read like a full payment below.
  if (documentCancelledAsOf(ctx, item.document_id, asOf)) return 'cancelled';

  const current = openByDoc.get(item.document_id);
  const currentPrincipal = current === undefined ? 0 : principalOf(current);
  // No reduction since issue: nothing changed that would make the frozen demand a lie.
  if (issuedPrincipal - currentPrincipal <= 0) return null;

  // A present row reports its own payment and credit state; a row that left the set entirely (a full
  // payment nets openMinor to zero) is read from the allocation ledger. A fully credited invoice
  // keeps its row (openMinor unchanged; the credit rides a separate row), so it is always present.
  const paid = current === undefined ? documentPaidFaceAsOf(ctx, item.document_id, asOf) : current.paidMinor;
  const credited = current === undefined ? 0 : current.creditedOpenMinor;
  if (credited > 0 && paid <= 0) return 'credited';
  if (paid > 0) return currentPrincipal <= 0 ? 'paid' : 'partially_paid';
  if (credited > 0) return 'credited';
  // Reduced to nothing with no payment and no credit and no detected reversal: the claim is gone by
  // some other cancellation route. Named as cancelled rather than a settlement it never took.
  return 'cancelled';
}

/**
 * Every invoice named on an ISSUED (or sent) run that changed since issue, keyed by document id.
 * Empty for a proposed run (nothing is frozen yet) and for a run whose every item is unchanged.
 * The one call both the send path and the read model make, so they can never disagree on which
 * letters are safe to mail.
 *
 * `feeReversalAsOf` (D254 critic r3, the posting only): judge the `fee_reversed` cause as of `asOf` too, by the date of
 * the Storno entry, as every other cause is. A letter posted on a day before its fee was reversed then needs no reason.
 * The send and the read model leave it off and count any reversal, whatever its date (the behaviour before).
 */
export function dunningRunChangesSinceIssue(
  ctx: WorkspaceContext,
  run: RunRow,
  asOf: string,
  options: { readonly feeReversalAsOf?: boolean } = {},
): Map<string, DunningItemChange> {
  const changes = new Map<string, DunningItemChange>();
  if (run.status !== 'issued' && run.status !== 'sent') return changes;

  const items = ctx.store.db
    .prepare('SELECT document_id, principal_minor, overdue_minor, demanded_fee_minor, sent_at, due_date, taken_back_on FROM dunning_item WHERE workspace_id = ? AND run_id = ?')
    .all(ctx.workspaceId, run.id) as Pick<ItemRow, 'document_id' | 'principal_minor' | 'overdue_minor' | 'demanded_fee_minor' | 'sent_at' | 'due_date' | 'taken_back_on'>[];
  if (items.length === 0) return changes;
  // D169: the fee the frozen letters demand is gone (reversed by `dunning_fee_reverse`, or by a raw
  // Storno in a book written before it). The invoice's own causes are named first; a letter whose
  // invoice is unchanged but which demands the reversed fee is `fee_reversed`.
  const feeReversed = (options.feeReversalAsOf === true ? feeReversalAsOf(ctx, run, asOf) : feeReversalOf(ctx, run)) !== null;

  const open = listOpenItems(ctx, { asOf });
  const openByDoc = new Map<string, OpenItem>();
  if (open.ok) {
    for (const it of open.items as OpenItem[]) {
      if (it.kind === 'document' && it.documentId !== null && !openByDoc.has(it.documentId)) {
        openByDoc.set(it.documentId, it);
      }
    }
  }

  const agreed = dueExtensions(ctx, asOf);
  const named = new Set(items.filter((i) => i.sent_at === null).map((i) => i.document_id));
  const heldBack = new Set(splitHeldBack(ctx, [...openByDoc.values()].filter((i) => named.has(i.documentId as string)), asOf).leftOut.map((l) => l.item.documentId));
  for (const item of items) {
    // More time decides before a part payment or a credit: such a letter is taken back, never recorded as posted with a
    // reason. An invoice with nothing open has no day any more, so its own cause names it.
    const current = openByDoc.get(item.document_id);
    const waits = item.taken_back_on !== null
      || (item.sent_at === null && current !== undefined && principalOf(current) > 0 && agreedLaterThan(agreed, item.document_id, item.due_date));
    const change = (waits ? 'more_time' : classifyItemChange(ctx, item, openByDoc, asOf))
      ?? (feeReversed && item.demanded_fee_minor > 0 ? 'fee_reversed' : null)
      ?? (heldBack.has(item.document_id) ? 'held_back' : null);
    if (change !== null) changes.set(item.document_id, change);
  }
  return changes;
}

interface ItemView {
  /** The `dunning_item` row's own id: the A14 `dunningItemId` allocation target once the fee books. */
  id: string;
  documentId: string;
  debtorId: string;
  debtorName: string | null;
  number: string | null;
  level: number;
  currency: string;
  overdueMinor: number;
  feeMinor: number;
  /** True when the fee is on the ledger. May flip AFTER issue (the C8 recovery); the demand never does. */
  feeBooked: boolean;
  /** The invoice's own open amount at issue, net of earlier fees: the Art. 104 interest base. */
  principalMinor: number;
  /** D73's frozen demand: the fee THIS letter asks for, snapshotted at issue and never rewritten. */
  demandedFeeMinor: number;
  interestMinor: number | null;
  daysOverdue: number;
  dueDate: string | null;
  sentAt: string | null;
  sendError: string | null;
  /** D254 item 5: the day this letter went into the post (`dunning_posting`), or null (emailed, or not sent). */
  postedOn: string | null;
  /**
   * D254 owner answer A (28.11.2026): the day this letter's email was delivered (the relay's `sent` dispatch record,
   * else the `sent_at` of a letter that was not posted), in the book's `time.zone`; null when no email is known to
   * have left. A letter posted and then also emailed names both days.
   */
  emailedOn: string | null;
  /**
   * D254 critic r3: true when this letter was posted while its email was on the wire (`dunning_posting.email_in_flight`)
   * and no dispatch record of the letter as late as the posting has settled that email since (the forecast's rule, A40):
   * the email may also have reached the customer.
   */
  emailUnsettled: boolean;
  /** D233 (US-A15.8): the payment window this letter names, frozen at issue (null before P2). */
  deadlineDays: number | null;
  /** D233 (US-A15.8): the letter date plus `deadlineDays`, derived (null before P2). */
  payByDate: string | null;
  /** D233 (US-A15.9): the first day the Verzugszins note counts (null: no note). */
  interestFrom: string | null;
  /** D233 (US-A15.9): the days the note counts, `interestFrom` to the letter date inclusive. */
  interestDays: number | null;
  /**
   * K-31 f1/f2: the distinct cause this named invoice changed since the run was ISSUED, or null when
   * it is unchanged (or the run is still proposed). Computed as of today from A16's live derivation,
   * so the Studio warns the operator BEFORE they manually mail or download a letter that names a
   * paid, partially paid, cancelled or credited invoice. Never rewrites the frozen figures (D73).
   */
  changeSinceIssue: DunningItemChange | null;
  /**
   * D174: true when this unsent letter was re-issued without the run's reversed fee (its demand was
   * re-frozen). Read from the append-only audit row, never a stored flag. The superseded demand is
   * `feeMinor` (the fee this letter asked for before the re-freeze).
   */
  reissuedWithoutFee: boolean;
  /** D344 (US-A16.22): the day this letter was taken back before it left; it counts for no level then. */
  takenBackOn: string | null;
}

/**
 * US-A15.20: the credit marks of a run. A proposed run is worked out now, as of today in the book's own `time.zone`, the
 * day an issue would check on; an issued one reads what the issue wrote down.
 */
function creditsOfRun(ctx: WorkspaceContext, run: RunRow, items: readonly ItemRow[]): DunningCreditMark[] {
  if (run.status !== 'proposed') return readCreditMarks(ctx, run.id, 'named');
  if (runNetCreditsOf(ctx, run.id) === 'ignore') return [];
  return liveCreditMarks(ctx, run, items);
}

/** The invoices an issue of this proposed run under `skip` would leave out as the book stands (the agent's pin). */
export function leftOutAtIssue(ctx: WorkspaceContext, runId: string): string[] {
  const run = readRun(ctx, runId);
  if (run === undefined || run.status !== 'proposed') return [];
  const items = ctx.store.db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(ctx.workspaceId, runId) as ItemRow[];
  return liveCreditMarks(ctx, run, items).filter((m) => m.covers).flatMap((m) => m.documentIds).sort();
}

/**
 * US-A15.34: the lines of a proposed run that an issue now would ask MORE for than proposed (a credit note cancelled, a
 * payment taken back, a fee booked since), by invoice, with what it would freeze. A line the issue drops, or asks the same
 * or less for, is not in it.
 */
export function risenAtIssue(ctx: WorkspaceContext, runId: string): Map<string, { overdueMinor: number; principalMinor: number }> {
  const risen = new Map<string, { overdueMinor: number; principalMinor: number }>();
  const run = readRun(ctx, runId);
  if (run === undefined || run.status !== 'proposed') return risen;
  const today = dayInZone(workZone(ctx), ctx.clock.now());
  const open = listOpenItems(ctx, { asOf: today });
  if (!open.ok) return risen;
  const check = issueCheck(ctx, open.items as OpenItem[], today, run.run_date, run.id);
  const items = ctx.store.db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(ctx.workspaceId, runId) as ItemRow[];
  for (const i of items) {
    const checked = check(i);
    if ('drop' in checked || askOf(checked.row, 0) <= i.overdue_minor) continue;
    risen.set(i.document_id, { overdueMinor: askOf(checked.row, 0), principalMinor: principalOf(checked.row) });
  }
  return risen;
}

function liveCreditMarks(ctx: WorkspaceContext, run: RunRow, items: readonly ItemRow[]): DunningCreditMark[] {
  const today = dayInZone(workZone(ctx), ctx.clock.now());
  const open = listOpenItems(ctx, { asOf: today });
  if (!open.ok) return [];
  const check = issueCheck(ctx, open.items as OpenItem[], today, run.run_date, run.id);
  return creditMarks(ctx, open.items as OpenItem[], items.flatMap((i) => {
    const checked = check(i);
    // A line the issue drops asks for nothing: paid or cancelled since, issued by another run, too soon, or (D344) more time given.
    return 'drop' in checked ? [] : [{ documentId: i.document_id, debtorId: i.debtor_id, currency: i.currency, minor: askOf(checked.row, i.fee_minor) }];
  }));
}

function besideView(ctx: WorkspaceContext, run: RunRow, items: readonly ItemRow[], changed: boolean): Record<string, unknown> {
  if (run.status === 'sent') return {};
  if (run.status === 'issued') {
    if (!changed) return {};
    // US-A16.22: the run whose own letter waits names it, with what it waits for and the way out.
    const now = listOpenItems(ctx, { asOf: dayInZone(workZone(ctx), ctx.clock.now()) });
    return now.ok ? waitingLettersOf(ctx, now.items as OpenItem[], run.id) : {};
  }
  const open = listOpenItems(ctx, { asOf: run.run_date });
  const on = new Set(items.map((i) => i.document_id));
  return open.ok ? { ...besideTheRun(ctx, open.items as OpenItem[], run.run_date, on) } : {};
}

/** The full view of one run: its items, grouped per debtor the way the letters group. */
export function runView(ctx: WorkspaceContext, run: RunRow): Record<string, unknown> {
  // K-31: the settlement re-validation reaches the READ model (the manual/download path), not only
  // the never-present relay send. Computed once per run view, as of today in the book's own `time.zone` (D172; D254,
  // the owner's answer of 28.11.2026): the day the send and the posting check on, so the warning never disagrees.
  const changes = dunningRunChangesSinceIssue(ctx, run, dayInZone(workZone(ctx), ctx.clock.now()));
  const items = ctx.store.db
    .prepare(
      `SELECT i.*, c.name AS debtor_name
         FROM dunning_item i
         LEFT JOIN contact c ON c.id = i.debtor_id AND c.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND i.run_id = ?
        ORDER BY i.debtor_id, i.due_date, i.number`,
    )
    .all(ctx.workspaceId, run.id) as (ItemRow & { debtor_name: string | null })[];

  const reissued = new Set(
    (ctx.store.db
      .prepare(
        `SELECT a.entity_id AS id FROM audit_log a
           JOIN dunning_item i ON i.id = a.entity_id AND i.workspace_id = a.workspace_id
          WHERE a.workspace_id = ? AND a.entity_kind = 'dunning_item' AND a.action IN (?, ?) AND i.run_id = ?`,
      )
      .all(ctx.workspaceId, REFREEZE_WITHOUT_FEE_ACTION, REFREEZE_WITHOUT_FEE_REDATED_ACTION, run.id) as { id: string }[]).map((r) => r.id),
  );
  // D254 item 5: the letters a person posted, with their day (append-only `dunning_posting`, §H-TENANT).
  const postings = ctx.store.db
    .prepare('SELECT item_id AS id, posted_on AS day, recorded_at AS at, email_in_flight AS inFlight FROM dunning_posting WHERE workspace_id = ? AND run_id = ?')
    .all(ctx.workspaceId, run.id) as { id: string; day: string; at: string; inFlight: number }[];
  const postedOn = new Map(postings.map((r) => [r.id, r.day] as const));
  // Critic r3: a posting made while the letter's email was on the wire, and when it was recorded.
  const inFlightSince = new Map(postings.filter((r) => r.inFlight === 1).map((r) => [r.id, r.at] as const));
  // Owner answer A: when each letter's email was delivered, by debtor (the G05 `sent` records of this run, §H-TENANT).
  const zone = workZone(ctx);
  const emailedAt = new Map(
    (ctx.store.db
      .prepare(
        `SELECT contact_id AS debtorId, MAX(sent_at) AS at FROM dispatches
          WHERE workspace_id = ? AND dunning_run_id = ? AND outcome = 'sent' AND contact_id IS NOT NULL GROUP BY contact_id`,
      )
      .all(ctx.workspaceId, run.id) as { debtorId: string; at: string }[]).map((r) => [r.debtorId, r.at] as const),
  );
  const emailedOnOf = (i: ItemRow): string | null => {
    const at = emailedAt.get(i.debtor_id) ?? (postedOn.has(i.id) ? null : i.sent_at);
    return at === null ? null : dayInZone(zone, at);
  };
  // Critic r3: the email on the wire at the posting is settled once a dispatch record of the letter (`sent`, or
  // `failed`: the relay refused it) is as late as the posting or later, the rule the forecast reads (A40). §H-TENANT.
  const settledSince = ctx.store.db.prepare(
    'SELECT COUNT(*) AS n FROM dispatches WHERE workspace_id = ? AND dunning_run_id = ? AND contact_id = ? AND sent_at >= ?',
  );
  const emailUnsettledOf = (i: ItemRow): boolean => {
    const since = inFlightSince.get(i.id);
    if (since === undefined || emailedAt.has(i.debtor_id)) return false;
    return (settledSince.get(ctx.workspaceId, run.id, i.debtor_id, since) as { n: number }).n === 0;
  };
  const letterDates = new Map<string, string>();
  const letterDateFor = (debtorId: string): string => {
    const known = letterDates.get(debtorId);
    if (known !== undefined) return known;
    const d = letterDateOf(ctx, run, debtorId);
    letterDates.set(debtorId, d);
    return d;
  };
  const views: ItemView[] = items.map((i) => ({
    id: i.id,
    documentId: i.document_id,
    debtorId: i.debtor_id,
    debtorName: i.debtor_name,
    number: i.number,
    level: i.level,
    currency: i.currency,
    overdueMinor: i.overdue_minor,
    feeMinor: i.fee_minor,
    feeBooked: i.fee_booked === 1,
    principalMinor: i.principal_minor,
    demandedFeeMinor: i.demanded_fee_minor,
    interestMinor: i.interest_minor,
    daysOverdue: i.days_overdue,
    dueDate: i.due_date,
    sentAt: i.sent_at,
    sendError: i.send_error,
    postedOn: postedOn.get(i.id) ?? null,
    emailedOn: emailedOnOf(i),
    emailUnsettled: emailUnsettledOf(i),
    deadlineDays: i.deadline_days,
    payByDate: i.deadline_days === null ? null : addDaysIso(letterDateFor(i.debtor_id), i.deadline_days),
    interestFrom: i.interest_from,
    interestDays: i.interest_days,
    changeSinceIssue: changes.get(i.document_id) ?? null,
    reissuedWithoutFee: reissued.has(i.id),
    takenBackOn: i.taken_back_on,
  }));

  const snapshots = new Map<string, PartySnapshot | null>();
  for (const i of items) {
    if (!snapshots.has(i.debtor_id) || snapshots.get(i.debtor_id) === null) {
      snapshots.set(i.debtor_id, parsePartySnapshot(i.party_snapshot));
    }
  }
  const snapshotFor = (debtorId: string, its: readonly ItemView[]): { snapshot: PartySnapshot | null; snapshotRefused?: Record<string, unknown> } => {
    const snapshot = snapshots.get(debtorId) ?? null;
    if (snapshot === null) return { snapshot };
    const erasedDocument = erasedDebtorDocument(ctx, debtorId, its.map((i) => ({ document_id: i.documentId })));
    if (erasedDocument === null) return { snapshot };
    const refused = erasedRecordRefusal(ctx, erasedDocument);
    if (refused === null) return { snapshot };
    const { ok: _ok, ...why } = refused as unknown as Record<string, unknown>;
    return { snapshot: null, snapshotRefused: why };
  };
  // D344 (US-A15.33): the text a person added to this letter, issued or not, withheld like every typed word of an erased
  // customer (`debtors/caseWords.ts`).
  const words = caseWords(ctx);
  // A reason typed for the whole run can name any customer on it, also one who was taken out or dropped since.
  const override = readNetCreditsOverride(ctx, run.id);
  const runWords = (text: string | null): string | null =>
    text === null || [...invoicesEverOnRun(ctx, run.id)].some((documentId) => words(documentId, text) === null) ? null : text;
  const letterFor = (debtorId: string, its: readonly ItemView[]) => {
    const parties = snapshotFor(debtorId, its);
    const texts = items.filter((i) => i.debtor_id === debtorId).map((i) => ({ letter_text: words(i.document_id, i.letter_text) }));
    return { ...parties, letterText: parties.snapshotRefused === undefined ? letterTextOf(texts) : null };
  };
  const credits = creditsOfRun(ctx, run, items);
  const debtors = new Map<string, { debtorId: string; debtorName: string | null; items: ItemView[] }>();
  for (const v of views) {
    const group = debtors.get(v.debtorId) ?? { debtorId: v.debtorId, debtorName: v.debtorName, items: [] };
    group.items.push(v);
    debtors.set(v.debtorId, group);
  }

  return {
    runId: run.id,
    runDate: run.run_date,
    status: run.status,
    feeEntryId: run.fee_entry_id,
    feeSkippedReason: run.fee_skipped_reason,
    // D169: the mirror that reversed the run's fee (derived from the ledger chain, never stored), or null.
    feeReversalEntryId: feeReversalOf(ctx, run),
    createdBy: run.created_by,
    createdAt: run.created_at,
    issuedAt: run.issued_at,
    sentAt: run.sent_at,
    items: views,
    ...runEditView(ctx, run.id),
    // D344: on a proposal, the overdue invoices left out with why, and the letters still waiting to be taken back.
    ...besideView(ctx, run, items, changes.size > 0),
    // US-A15.20: a value chosen for this run instead of the setting, with its reason; null when the setting holds.
    netCreditsOverride: override === null ? null : { ...override, reason: runWords(override.reason) },
    // US-A15.20: the customers this run left out because what they have with us covers everything it would ask.
    leftOut: readCreditMarks(ctx, run.id, 'left_out').map((m) => ({ ...m, debtorName: resolveContactRef(ctx, m.debtorId)?.name ?? null })),
    debtors: [...debtors.values()].map((g) => ({
      debtorId: g.debtorId,
      debtorName: g.debtorName,
      itemCount: g.items.length,
      maxLevel: Math.max(...g.items.map((i) => i.level)),
      // A per-currency sum, never a cross-currency one: francs and euros do not add (P11). The fee
      // in this total is the FROZEN demand (D73): what the letter asks for, which a later recovery
      // never rewrites. On a proposed run the demand is not frozen yet, so the PLANNED fee stands
      // in (it is what issue will freeze, barring a period lock).
      totalsByCurrency: g.items.reduce<Record<string, number>>((acc, i) => {
        const fee = run.status === 'proposed' ? i.feeMinor : i.demandedFeeMinor;
        acc[i.currency] = (acc[i.currency] ?? 0) + i.overdueMinor + fee;
        return acc;
      }, {}),
      // US-A15.20: what this customer has with us, one entry per currency the run asks in, never one per invoice.
      // An issued run keeps the contact ids it was issued with, on its lines and on its marks, whatever was merged since.
      credits: credits.filter((m) => m.debtorId === (run.status === 'proposed' ? resolveContactRef(ctx, g.debtorId)?.id ?? g.debtorId : g.debtorId)),
      sent: g.items.every((i) => i.sentAt !== null),
      sendError: g.items.find((i) => i.sendError !== null)?.sendError ?? null,
      // D254 item 5: the day a person posted this letter (it then counts as sent), or null.
      postedOn: g.items.find((i) => i.postedOn !== null)?.postedOn ?? null,
      // Owner answer A (28.11.2026): the day its email was delivered, or null; beside postedOn when both happened.
      emailedOn: g.items.find((i) => i.emailedOn !== null)?.emailedOn ?? null,
      // Critic r3: posted while its email was on the wire, and that email never settled: it may have arrived too.
      emailUnsettled: g.items.some((i) => i.emailUnsettled),
      // K-31 f1: the per-debtor warning the Studio reads BEFORE offering a manual mail or download.
      // A letter is held whole (K-32/D73) when ANY invoice it names changed since issue; the reason
      // is the first changed invoice's distinct cause, and every changed invoice is listed.
      changedSinceIssue: g.items.some((i) => i.changeSinceIssue !== null),
      changeReason: g.items.find((i) => i.changeSinceIssue !== null)?.changeSinceIssue ?? null,
      changedDocumentIds: g.items.filter((i) => i.changeSinceIssue !== null).map((i) => i.documentId),
      // D174: this debtor's unsent letter was re-issued without the reversed fee.
      reissuedWithoutFee: g.items.some((i) => i.reissuedWithoutFee),
      // D344 (US-A16.22): the day this customer's letter was taken back, or null.
      takenBackOn: g.items.find((i) => i.takenBackOn !== null)?.takenBackOn ?? null,
      // D174 Q9: the date this debtor's letter carries (the run date unless re-issued under `today`).
      letterDate: letterDateFor(g.debtorId),
      // D233 (US-A15.7): the party blocks frozen at issue ("Stand bei Ausstellung"), or null (a proposal,
      // or a run issued before P2, whose reprint reads today's data and says so).
      // C00 x D233 (integration critic blocker): an erased debtor's frozen blocks are the retained record, read
      // back under S1a's rule only (a person holding `export`); every other caller sees null and the refusal.
      ...letterFor(g.debtorId, g.items),
      // D233 (US-A15.8): the latest pay-by date this letter names (null before P2 or on no window).
      payByDate: g.items.reduce<string | null>((m, i) => (i.payByDate !== null && (m === null || i.payByDate > m) ? i.payByDate : m), null),
    })),
  };
}

export interface ListDunningRunsInput {
  status?: string;
  from?: string;
  to?: string;
  savedViewId?: string;
}

/** The run-history ceiling, mirroring A17's posture: load all, flag truncation. */
export const DUNNING_RUN_LIST_CEILING = 500;

export function listDunningRuns(ctx: WorkspaceContext, input: ListDunningRunsInput = {}): Result {
  const guard = optionalDate(input.from, 'from') ?? optionalDate(input.to, 'to');
  if (guard) return guard;
  if (input.status !== undefined && !(DUNNING_RUN_STATUSES as readonly string[]).includes(input.status)) {
    return err('invalid_input', { field: 'status', allowed: [...DUNNING_RUN_STATUSES] });
  }

  // G00's saved-view seam: the same one-line resolution every other list verb uses.
  const viewed = applySavedView(ctx, 'dunning_run', input);
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;

  const clauses = ['r.workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.status !== undefined) {
    clauses.push('r.status = ?');
    params.push(filter.status);
  }
  if (filter.from !== undefined) {
    clauses.push('r.run_date >= ?');
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    clauses.push('r.run_date <= ?');
    params.push(filter.to);
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT r.*,
              (SELECT COUNT(*) FROM dunning_item i
                WHERE i.workspace_id = r.workspace_id AND i.run_id = r.id) AS item_count,
              (SELECT COUNT(DISTINCT i.debtor_id) FROM dunning_item i
                WHERE i.workspace_id = r.workspace_id AND i.run_id = r.id) AS debtor_count,
              (SELECT COALESCE(MAX(i.level), 0) FROM dunning_item i
                WHERE i.workspace_id = r.workspace_id AND i.run_id = r.id) AS max_level
         FROM dunning_run r
        WHERE ${clauses.join(' AND ')}
        ORDER BY r.run_date DESC
        LIMIT ?`,
    )
    .all(...params, DUNNING_RUN_LIST_CEILING + 1) as (RunRow & {
    item_count: number;
    debtor_count: number;
    max_level: number;
  })[];
  const truncated = rows.length > DUNNING_RUN_LIST_CEILING;

  return ok({
    runs: rows.slice(0, DUNNING_RUN_LIST_CEILING).map((r) => ({
      runId: r.id,
      runDate: r.run_date,
      status: r.status,
      itemCount: r.item_count,
      debtorCount: r.debtor_count,
      maxLevel: r.max_level,
      feeEntryId: r.fee_entry_id,
      feeSkippedReason: r.fee_skipped_reason,
      issuedAt: r.issued_at,
      sentAt: r.sent_at,
    })),
    truncated,
  });
}

export interface GetDunningRunInput {
  runId?: string;
}

export function getDunningRun(ctx: WorkspaceContext, input: GetDunningRunInput): Result {
  const guard = requireString(input.runId, 'runId');
  if (guard) return guard;
  const run = readRun(ctx, input.runId as string);
  if (run === undefined) return err('not_found', { runId: input.runId });
  return ok(runView(ctx, run));
}
