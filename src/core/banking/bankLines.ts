/**
 * A39, the bank line's ONE state (spec §0 items 1 to 3, §4.2): the enumerations, the state predicate,
 * the one link writer and the one supersession.
 *
 * WHY THIS FILE IS THE ONLY WRITER OF `bank_txn_link`. Before A39 three places inserted a link
 * (`confirmCamtMatch`, `createEntryForTxn`, `markBatchPaid`) and none could ever take one back, so a
 * reversed booking stayed "Zugeordnet" forever (walk B11.2). Every decision on a line now goes through
 * `writeLineLink`, which writes the link AND its `bank_line_decision` row in the caller's transaction,
 * and every correction goes through `supersedeActiveLink`, which stamps the decision and never deletes
 * anything. The storage guards in `bankInboxSchema.ts` hold the same rules for any future writer.
 *
 * THE STATE IS DERIVED, IN ONE PLACE, FOR BOTH FACES. `lineStateOf` answers it for one line in code,
 * `LINE_STATE_JOINS`/`LINE_STATE_EXPR` answer it in SQL for a page of lines (the inbox, the statement
 * list, the board, A25's review packet and G22's check all use this fragment, so no two counts can
 * disagree about one line: the B10.2 / G22 disagreement was exactly two predicates over the same row).
 * A line is `open` without a live decision, else the decision's `state`. There is no stale branch (spec
 * L3): an entry a live decision holds cannot be reversed by any other verb (`reverseEntry.ts` refuses
 * `owned_by reopen_bank_line`), so a live decision never points at money that is gone.
 *
 * §H-TENANT: every statement here binds `workspace_id`.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { resolveRole, isRejection } from '../payments/accounts.js';
import { deriveStatutoryOnPost } from '../files/postedFloor.js';
import { approvingActionIds } from '../agent/approving.js';
import { appendDraftHistory } from '../agent/draftHistory.js';
import type { CamtClassification, CamtCreditDebit } from './camt.js';
import { duplicateDecisionPending } from './statementDedupe.js';
import { bankLineReceiptRefusal } from '../files/receiptGuard.js';
import { assignmentOnLineDecided, assignmentOnLineReopened } from './belegAssignmentStore.js';

/**
 * A refusal found INSIDE a memoised write, thrown so nothing commits and nothing is memoised, and unwrapped
 * by every runner that writes a bank-line decision (`runBankGuarded` here and in `bankBooking.ts`, the A21
 * and A18 runners). The one writer throws it for every claim rule, so no storage error reaches a caller.
 */
export class BankAbort {
  constructor(public readonly result: Err) {}
}

// --- The closed enumerations (§H-ENUM, single point) ---------------------------------------------

export const BANK_LINE_STATES = ['open', 'booked', 'matched', 'ignored'] as const;
export type BankLineState = (typeof BANK_LINE_STATES)[number];

/** Why a line was ignored (owner answer 1). The balance comparison is the arbiter, not the count. */
export const BANK_LINE_IGNORE_REASONS = [
  'booked_elsewhere',
  'clearing_account',
  'before_start',
  'duplicate',
  'other',
] as const;
export type BankLineIgnoreReason = (typeof BANK_LINE_IGNORE_REASONS)[number];

/** What a decision was (the `target_kind` of `bank_line_decision`). */
export const BANK_LINE_TARGET_KINDS = [
  'open_item',
  'payment_batch',
  'existing_entry',
  'accounts',
  'ignore',
  'legacy',
  // D178 E3 (A39 §17.1, §17.3): booked to a contact (a Guthaben or an Anzahlung), or settling Spesen.
  'contact',
  'expense_claims',
] as const;
export type BankLineTargetKind = (typeof BANK_LINE_TARGET_KINDS)[number];

/** The link row's own `kind` vocabulary (A20's three plus A39's `ignored`). */
export type BankLinkKind = 'payment' | 'journal_entry' | 'payment_batch' | 'ignored';

// --- Row shapes -----------------------------------------------------------------------------------

export interface BankTxnRow {
  id: string;
  workspace_id: string;
  bank_account_id: string;
  statement_id: string;
  entry_key: string;
  entry_ref: string | null;
  amount_minor: number;
  currency: string;
  credit_debit: CamtCreditDebit;
  booking_date: string | null;
  value_date: string | null;
  reference_kind: string;
  reference_value: string | null;
  payer_name: string | null;
  reversal_ind: number;
  btc_domain: string | null;
  btc_family: string | null;
  btc_sub_family: string | null;
  batch_pmt_inf_id: string | null;
  classification: CamtClassification;
  credit_id: string | null;
  created_at: string;
}

export interface BankTxnDetailRow {
  counterparty_name: string | null;
  counterparty_iban: string | null;
  remittance_text: string | null;
  end_to_end_id: string | null;
}

/** The line's active link, whichever era wrote it. */
export interface ActiveLink {
  linkId: string;
  kind: BankLinkKind;
  targetId: string;
  /** True for a link written before A39 (no decision row). */
  legacy: boolean;
  state: Exclude<BankLineState, 'open'>;
  targetKind: BankLineTargetKind;
  entryId: string | null;
  paymentId: string | null;
  journalLineId: string | null;
  ignoreReason: string | null;
  note: string | null;
  remainderMode: string | null;
  remainderMinor: number | null;
  acceptDifference: boolean;
  differenceMinor: number | null;
  createdBy: string | null;
  createdAt: string;
  /** D175/D176: the Buchungsregel the decision was taken by (`rule_id`), or null. */
  ruleId: string | null;
  /** D178 E3: the contact a `contact` target booked the line to (`contact_id`), or null. */
  contactId: string | null;
  /** N03: the Buchungsregel whose proposal stood on the line when it was booked, or null (`proposed_rule_id`). */
  proposedRuleId: string | null;
  /** N03: whether that booking differed from the rule (null exactly when `proposedRuleId` is null). */
  ruleChanged: boolean | null;
  /** N04: the channel of an automatic booking (`autobook:<ruleId>`), null for every other decision. */
  channel: string | null;
}

/** A line's state and, when it is decided, the decision behind it. */
export interface LineState {
  state: BankLineState;
  /** The live decision: null exactly when the line is `open`. */
  link: ActiveLink | null;
  /** The A21 queue row's status for a credit, when there is one. */
  creditStatus: string | null;
}

// --- Small readers ----------------------------------------------------------------------------------

export function readBankTxn(ctx: WorkspaceContext, bankTxnId: string): BankTxnRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM bank_txn WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, bankTxnId) as BankTxnRow | undefined;
}

export function readBankTxnDetail(ctx: WorkspaceContext, bankTxnId: string): BankTxnDetailRow | undefined {
  return ctx.store.db
    .prepare(
      'SELECT counterparty_name, counterparty_iban, remittance_text, end_to_end_id FROM bank_txn_detail WHERE workspace_id = ? AND bank_txn_id = ?',
    )
    .get(ctx.workspaceId, bankTxnId) as BankTxnDetailRow | undefined;
}

/** The line's SIGNED amount: money in is positive, money out negative (the ledger's debit sign on a bank asset). */
export function signedAmountOf(row: Pick<BankTxnRow, 'amount_minor' | 'credit_debit'>): number {
  return row.credit_debit === 'CRDT' ? row.amount_minor : -row.amount_minor;
}

/** The date a line is booked on (the booking date, else the value date). */
export function lineBookingDate(row: Pick<BankTxnRow, 'booking_date' | 'value_date' | 'created_at'>): string {
  return row.booking_date ?? row.value_date ?? row.created_at.slice(0, 10);
}

/**
 * The line's value date (else its booking date). A RANKING signal only (A36's proximity window): every
 * booking, settlement, balance figure and G22 count uses `lineBookingDate` (critic A39-5).
 */
export function lineValueDate(row: Pick<BankTxnRow, 'booking_date' | 'value_date' | 'created_at'>): string {
  return row.value_date ?? row.booking_date ?? row.created_at.slice(0, 10);
}

interface ActiveRow {
  id: string;
  kind: BankLinkKind;
  created_by: string | null;
  created_at: string;
  state: string;
  target_kind: string;
  entry_id: string | null;
  payment_id: string | null;
  journal_line_id: string | null;
  ignore_reason: string | null;
  note: string | null;
  remainder_mode: string | null;
  remainder_minor: number | null;
  accept_difference: number;
  difference_minor: number | null;
  rule_id: string | null;
  contact_id: string | null;
  proposed_rule_id: string | null;
  rule_changed: number | null;
  channel: string | null;
}

/**
 * The line's ACTIVE decision: the one decision row not stamped superseded (the partial unique index
 * allows at most one). ONE CLAIM MODEL, NO LEGACY READ PATH (critic A39R2-1): a link without a decision
 * row is inert (generation 8 adopted every pre-A39 link once, spec L1), and nothing here reads a link's
 * `target_id`, a column G04's restore cannot remap (spec C7).
 */
const ACTIVE_LINK_SQL = `
  SELECT l.id, l.kind, l.created_by, l.created_at,
         d.state, d.target_kind, d.entry_id, d.payment_id, d.journal_line_id,
         d.ignore_reason, d.note, d.remainder_mode, d.remainder_minor, d.accept_difference,
         d.difference_minor, d.rule_id, d.contact_id, d.proposed_rule_id, d.rule_changed, d.channel
    FROM bank_line_decision d
    JOIN bank_txn_link l ON l.id = d.link_id
   WHERE d.workspace_id = ? AND d.bank_txn_id = ? AND d.superseded_at IS NULL
   LIMIT 1`;

/** The line's ACTIVE link, or undefined when the line has none. */
export function readActiveLink(ctx: WorkspaceContext, bankTxnId: string): ActiveLink | undefined {
  const row = ctx.store.db.prepare(ACTIVE_LINK_SQL).get(ctx.workspaceId, bankTxnId) as ActiveRow | undefined;
  if (row === undefined) return undefined;
  // What the decision names, from DECLARED references only (critic A39R2-1): a run's id is read through
  // its claimed payments, never from the link's `target_id`, which a restore leaves pointing elsewhere.
  const batchId =
    row.kind === 'payment_batch'
      ? ((
          ctx.store.db
            .prepare(
              `SELECT i.batch_id AS b FROM bank_line_claim c
                 JOIN payment p ON p.workspace_id = c.workspace_id AND p.journal_entry_id = c.entry_id
                 JOIN payment_batch_item i ON i.workspace_id = p.workspace_id AND i.posted_payment_id = p.id
                WHERE c.workspace_id = ? AND c.link_id = ? LIMIT 1`,
            )
            .get(ctx.workspaceId, row.id) as { b: string } | undefined
        )?.b ?? null)
      : null;
  return {
    linkId: row.id,
    kind: row.kind,
    targetId: batchId ?? row.entry_id ?? row.payment_id ?? row.ignore_reason ?? '',
    legacy: row.target_kind === 'legacy',
    state: row.state as ActiveLink['state'],
    targetKind: row.target_kind as BankLineTargetKind,
    entryId: row.entry_id,
    paymentId: row.payment_id,
    journalLineId: row.journal_line_id,
    ignoreReason: row.ignore_reason,
    note: row.note,
    remainderMode: row.remainder_mode,
    remainderMinor: row.remainder_minor,
    acceptDifference: row.accept_difference === 1,
    differenceMinor: row.difference_minor,
    createdBy: row.created_by,
    createdAt: row.created_at,
    ruleId: row.rule_id,
    contactId: row.contact_id,
    proposedRuleId: row.proposed_rule_id,
    ruleChanged: row.rule_changed === null ? null : row.rule_changed === 1,
    channel: row.channel,
  };
}

function creditRowStatus(ctx: WorkspaceContext, creditId: string | null): string | null {
  if (creditId === null) return null;
  const row = ctx.store.db
    .prepare('SELECT status FROM reconciliation_match WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, creditId) as { status: string } | undefined;
  return row?.status ?? null;
}

/**
 * SQL: the entry `entryExpr` (of workspace `wsExpr`) has a POSTED reversal. One definition for the
 * existing-entry guard, the proposals and the transfer guard: an entry with a Storno backs no line, and
 * neither does the Storno itself (`reverses_entry_id` set).
 */
export function HAS_REVERSAL_SQL(entryExpr: string, wsExpr: string): string {
  return `EXISTS (SELECT 1 FROM journal_entry rv WHERE rv.workspace_id = ${wsExpr} AND rv.reverses_entry_id = ${entryExpr} AND rv.status = 'posted')`;
}

/** The posted reversal of `entryId`, or null when it has none. */
export function reversalOf(ctx: WorkspaceContext, entryId: string | null): string | null {
  if (entryId === null) return null;
  const row = ctx.store.db
    .prepare("SELECT id FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted' ORDER BY rowid LIMIT 1")
    .get(ctx.workspaceId, entryId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Whether `entryId` has a posted reversal (spec §4.6: `entryIsReversed` is exactly that). */
export function entryIsReversed(ctx: WorkspaceContext, entryId: string | null): boolean {
  return reversalOf(ctx, entryId) !== null;
}

/** The line's one state (spec §4.2), the code twin of `LINE_STATE_EXPR`. */
export function lineStateOf(ctx: WorkspaceContext, row: BankTxnRow): LineState {
  const creditStatus = creditRowStatus(ctx, row.credit_id);
  const link = readActiveLink(ctx, row.id);
  if (link === undefined) return { state: 'open', link: null, creditStatus };
  return { state: link.state, link, creditStatus };
}

/**
 * The SQL twin of `lineStateOf`, for a page of lines under alias `t` (a `bank_txn`). Append
 * `LINE_STATE_JOINS(t)` to the FROM clause and select `LINE_STATE_EXPR(t)`. The decision join yields at
 * most one row per line because the partial unique index allows at most one active decision.
 */
export function LINE_STATE_JOINS(t: string): string {
  return `
    LEFT JOIN bank_line_decision ad_${t} ON ad_${t}.workspace_id = ${t}.workspace_id AND ad_${t}.bank_txn_id = ${t}.id
          AND ad_${t}.superseded_at IS NULL`;
}

export function LINE_STATE_EXPR(t: string): string {
  return `(CASE WHEN ad_${t}.link_id IS NULL THEN 'open' ELSE ad_${t}.state END)`;
}

// --- The one writer and the one supersession ----------------------------------------------------------

export interface WriteLineLinkInput {
  bankTxnId: string;
  kind: BankLinkKind;
  targetId: string;
  state: Exclude<BankLineState, 'open'>;
  targetKind: BankLineTargetKind;
  entryId?: string | null;
  paymentId?: string | null;
  journalLineId?: string | null;
  ignoreReason?: string | null;
  note?: string | null;
  remainderMode?: string | null;
  remainderMinor?: number | null;
  acceptDifference?: boolean;
  differenceMinor?: number | null;
  /** D175 (critic D175-C5): the Buchungsregel a `rule` target booked the line by; null otherwise. */
  ruleId?: string | null;
  /** D178 E3 (A39 §17.7): the contact a `contact` target booked the line to; null otherwise. */
  contactId?: string | null;
  /**
   * The bank legs (`journal_line` ids on the Bankkonto's ledger account) this decision accounts for
   * (critic A39-1/A39-2). Every booked or matched decision claims at least one; an ignore claims none.
   */
  claims?: readonly string[];
}

/**
 * Record a decision on a line: ONE link row, its decision row and one claim row per bank leg it accounts
 * for, in the caller's transaction. THE CLAIM RULES LIVE HERE, AT THE ONE WRITER (critic A39R2-4, A39R2-6,
 * A39R2-8: every writer used to check its own subset), and each refuses with a typed `BankAbort`, never a
 * storage error:
 *   - the line has no live decision (`line_not_open`);
 *   - every claimed leg is a posted journal line of THIS workspace on THIS line's Bankkonto ledger
 *     (`claim_off_account`: a run funded by another account's line cannot claim the run's legs);
 *   - no claimed leg is held by another live decision (`entry_already_linked`, naming the holder), which
 *     is exactly what the partial unique index enforces underneath;
 *   - a booked or matched decision claims at least one leg, and its legs sum to the line's signed amount
 *     less the recorded accepted difference (`amount_mismatch`).
 */
export function writeLineLink(ctx: WorkspaceContext, input: WriteLineLinkInput): string {
  const row = readBankTxn(ctx, input.bankTxnId);
  if (row === undefined) throw new BankAbort(err('not_found', { bankTxnId: input.bankTxnId }));
  const active = readActiveLink(ctx, input.bankTxnId);
  if (active !== undefined) {
    throw new BankAbort(
      err('line_not_open', { bankTxnId: row.id, state: active.state, linkId: active.linkId, targetKind: active.targetKind, staleProposal: true }),
    );
  }
  // D178 point 19 (A20 §11.4, critic R3-1): the ONE writer of a line decision refuses every decision but
  // an ignore while the line waits for its duplicate answer, readably, whichever verb called it (booking,
  // settlement, multi-bill match, payment run, rule). The trigger on bank_line_decision is the second line.
  if (input.state !== 'ignored') {
    const pending = duplicateDecisionPending(ctx, row.id);
    if (pending !== null) throw new BankAbort(pending);
  }
  const legs = validateClaims(ctx, row, input);
  const now = ctx.clock.now();
  const linkId = ctx.ids.next('btlk');
  ctx.store.db
    .prepare(
      `INSERT INTO bank_txn_link (id, workspace_id, bank_txn_id, kind, target_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(linkId, ctx.workspaceId, input.bankTxnId, input.kind, input.targetId, ctx.actor, now);
  insertDecision(ctx, linkId, input, now, null);
  const insert = ctx.store.db.prepare(
    `INSERT INTO bank_line_claim (link_id, workspace_id, bank_txn_id, journal_line_id, entry_id, amount_minor, released_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  );
  for (const leg of legs) insert.run(linkId, ctx.workspaceId, input.bankTxnId, leg.lineId, leg.entryId, leg.signedMinor);
  // D142 (A39 §11, OR 958f): the ONE chokepoint every booking and match passes. A Beleg attached to the
  // line while it was open becomes a retained voucher the moment the line is booked or matched, counted
  // from the later of the line's date and its claimed entries' dates, in this same transaction. A Beleg
  // attached afterwards derives in `linkFile`. Nothing here, and nothing on reopen, lowers a floor.
  if (input.state === 'booked' || input.state === 'matched') {
    // R1 (N02, `../files/receiptGuard.ts`), THE LIVENESS TRANSITION: a line becoming live judges every
    // receipt it already holds, after its decision row exists so the decision's own settlement (E1: the
    // payment and what it pays, the entry it links, the bills of its payment run) is no conflict. A
    // refusal rolls the whole decision back.
    const refused = bankLineReceiptRefusal(ctx, input.bankTxnId);
    if (refused !== null) throw new BankAbort(refused);
    deriveStatutoryOnPost(ctx, 'bank_txn', input.bankTxnId);
  }
  // A41.3 re-cut v2 (D184, I-D): THE ONE DECISION WRITER settles the line's receipt assignment: a booking that
  // carries its receipt consumes it, any other decision releases it, so no door that decides a line leaves an
  // active assignment behind on a decided line.
  assignmentOnLineDecided(ctx, input.bankTxnId, input.state, input.entryId ?? null);
  // D177 (A39 §16.1, critic D177-C6): the line is DECIDED, so no pending Vorschlag for it can still run.
  resolveLineDraftsOnDecision(ctx, input.bankTxnId, linkId);
  return linkId;
}

/** D177: the reason a pending Vorschlag carries once its line was decided by anyone. */
export const DRAFT_LINE_DECIDED_REASON = 'Zeile entschieden';

/**
 * D177: the bank-line verbs whose pending Vorschläge a decision of their line resolves. The A20 wrappers
 * (`create_entry_for_txn`, `confirm_match`) decide one line too (18.11.2026 finding: the Studio lists them as the
 * bank-line decision they stand for, so a person may book the line with edits instead): resolved alike, and an
 * undo of that decision gives them back (`reviveLineDraftsOnReopen`).
 */
const LINE_DRAFT_TOOLS: readonly string[] = ['book_bank_line', 'ignore_bank_line', 'create_entry_for_txn', 'confirm_match'];

/**
 * THE BATCH REACH (`BATCHABLE_VERBS` in `../attention/vorschlaege.ts`, defined here so the bank inbox reads it
 * without importing the attention module): the decisions on a bank line, each still approved one row at a time.
 */
export const BANK_BATCHABLE_VERBS: readonly string[] = ['book_bank_line', 'ignore_bank_line', 'confirm_match'];

/** The A20 wrappers whose drafted call reads as the `book_bank_line` decision it stands for (`bankLineViewOf`). */
export const BANK_LINE_WRAPPERS: readonly string[] = ['create_entry_for_txn', 'confirm_match'];

/**
 * D177 (A39 §16.1, critic D177-C6, owner ruling): when a bank line is DECIDED (booked, matched or ignored,
 * by anyone, through the one link writer), every remaining pending `book_bank_line` / `ignore_bank_line`
 * draft naming that line is resolved `rejected` with the reason "Zeile entschieden", stamped by the deciding
 * actor and moment, its drafting call backfilled in the trace, all in the decision's own transaction. It
 * could only ever refuse `line_not_open`; this is what clears a book's legacy duplicate the moment the line
 * is booked. Never the draft whose approval is making the decision (`approving.ts`: its commit mark would
 * roll the booking back), and never a row whose approval already committed (`committed_at`, D165).
 * Tenant-bound. Each row keeps the deciding link's id (`closed_by_link_id`), so a `reopen_bank_line` of
 * THAT decision gives the Vorschlag back (`reviveLineDraftsOnReopen` in `bankBooking.ts`).
 */
export function resolveLineDraftsOnDecision(ctx: WorkspaceContext, bankTxnId: string, linkId: string): string[] {
  const busy = approvingActionIds();
  const rows = ctx.store.db
    .prepare(
      `SELECT id, payload_json FROM agent_action
        WHERE workspace_id = ? AND status = 'pending' AND committed_at IS NULL
          AND action_tool IN (${LINE_DRAFT_TOOLS.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, ...LINE_DRAFT_TOOLS) as { id: string; payload_json: string }[];
  const resolve = ctx.store.db.prepare(
    `UPDATE agent_action SET status = 'rejected', resolved_at = ?, resolved_by = ?, reject_reason = ?, closed_by_link_id = ?, closure_kind = 'line_decided'
      WHERE workspace_id = ? AND id = ? AND status = 'pending' AND committed_at IS NULL`,
  );
  const trace = ctx.store.db.prepare('UPDATE agent_call SET resolved_by = ?, resolved_at = ? WHERE workspace_id = ? AND agent_action_id = ?');
  const done: string[] = [];
  for (const r of rows) {
    if (busy.includes(r.id)) continue;
    let named: unknown;
    try {
      named = (JSON.parse(r.payload_json) as { bankTxnId?: unknown }).bankTxnId;
    } catch {
      continue;
    }
    if (named !== bankTxnId) continue;
    const now = ctx.clock.now();
    if (resolve.run(now, ctx.actor, DRAFT_LINE_DECIDED_REASON, linkId, ctx.workspaceId, r.id).changes === 0) continue;
    appendDraftHistory(ctx, r.id, { event: 'closed', kind: 'line_decided', at: now, by: ctx.actor, reason: DRAFT_LINE_DECIDED_REASON, linkId });
    trace.run(ctx.actor, now, ctx.workspaceId, r.id);
    done.push(r.id);
  }
  return done;
}

/** The claim rules of `writeLineLink`, answering the validated legs or throwing a typed `BankAbort`. */
function validateClaims(ctx: WorkspaceContext, row: BankTxnRow, input: WriteLineLinkInput): BankLeg[] {
  const ids = [...new Set(input.claims ?? [])];
  const decided = input.state === 'booked' || input.state === 'matched';
  if (!decided) {
    if (ids.length > 0) throw new BankAbort(err('internal_error', { reason: 'an ignore decision claims no leg' }));
    return [];
  }
  if (ids.length === 0) {
    throw new BankAbort(err('amount_mismatch', { bankTxnId: row.id, lineAmountMinor: signedAmountOf(row), claimedMinor: 0, reason: 'a booked or matched line accounts for at least one bank leg' }));
  }
  const ledger = bankLedgerOfLine(ctx, row);
  const read = ctx.store.db.prepare(
    `SELECT jl.id AS lineId, jl.entry_id AS entryId, jl.debit_minor - jl.credit_minor AS signedMinor, jl.currency AS currency,
            jl.account_id AS accountId
       FROM journal_line jl JOIN journal_entry e ON e.id = jl.entry_id
      WHERE e.workspace_id = ? AND e.status = 'posted' AND jl.id = ?`,
  );
  const holder = ctx.store.db.prepare(
    'SELECT bank_txn_id AS txn FROM bank_line_claim WHERE workspace_id = ? AND journal_line_id = ? AND released_at IS NULL',
  );
  const legs: BankLeg[] = [];
  for (const id of ids) {
    const leg = read.get(ctx.workspaceId, id) as (BankLeg & { accountId: string }) | undefined;
    if (leg === undefined || ledger === undefined || leg.accountId !== ledger) {
      throw new BankAbort(err('claim_off_account', { bankTxnId: row.id, journalLineId: id, ledgerAccountId: ledger ?? null, reason: "a line accounts only for legs on its own Bankkonto's ledger account" }));
    }
    const held = holder.get(ctx.workspaceId, id) as { txn: string } | undefined;
    if (held !== undefined) {
      throw new BankAbort(err('entry_already_linked', { entryId: leg.entryId, journalLineId: id, bankTxnId: held.txn }));
    }
    // A payment posts in the book's base currency. Only its own bank leg, with the
    // exact signed base amount, can stand for the cash in the statement currency.
    if (leg.currency !== row.currency) {
      const payment = ctx.store.db.prepare(
        `SELECT CASE direction WHEN 'incoming' THEN amount_minor ELSE -amount_minor END AS signedMinor
           FROM payment
          WHERE workspace_id = ? AND journal_entry_id = ? AND bank_account_id = ? AND currency = ?
            AND status = 'posted'
            AND (CASE direction WHEN 'incoming' THEN base_amount_minor ELSE -base_amount_minor END) = ?`,
      ).get(ctx.workspaceId, leg.entryId, ledger, row.currency, leg.signedMinor) as { signedMinor: number } | undefined;
      if (payment === undefined) {
        throw new BankAbort(err('currency_mismatch', { bankTxnId: row.id, lineCurrency: row.currency, entryCurrency: leg.currency }));
      }
      legs.push({ lineId: leg.lineId, entryId: leg.entryId, signedMinor: payment.signedMinor, currency: row.currency });
    } else {
      legs.push({ lineId: leg.lineId, entryId: leg.entryId, signedMinor: leg.signedMinor, currency: leg.currency });
    }
  }
  const claimed = legs.reduce((s, l) => s + l.signedMinor, 0);
  const expected = signedAmountOf(row) - (input.differenceMinor ?? 0);
  if (claimed !== expected) {
    throw new BankAbort(err('amount_mismatch', { bankTxnId: row.id, lineAmountMinor: signedAmountOf(row), claimedMinor: claimed, differenceMinor: input.differenceMinor ?? null }));
  }
  return legs;
}

// --- Control accounts (critic A39-11) -----------------------------------------------------------------

/**
 * Whether `accountId` is one of A14's CONTROL accounts, the Debitoren (1100) or Kreditoren (2000)
 * collective account open items settle against. Money booked straight onto one moves a receivable or a
 * payable with no document behind it; the settlement path is `open_item`.
 */
export function controlAccountRoleOf(ctx: WorkspaceContext, accountId: string): 'receivable' | 'payable' | null {
  for (const role of ['receivable', 'payable'] as const) {
    const resolved = resolveRole(ctx, role);
    if (!isRejection(resolved) && resolved.id === accountId) return role;
  }
  return null;
}

// --- Bank legs: what a decision can claim -------------------------------------------------------------

/** The ledger account a line's Bankkonto books on, or undefined for an unregistered account. */
export function bankLedgerOfLine(ctx: WorkspaceContext, row: Pick<BankTxnRow, 'bank_account_id'>): string | undefined {
  const r = ctx.store.db
    .prepare('SELECT ledger_account_id FROM bank_account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, row.bank_account_id) as { ledger_account_id: string } | undefined;
  return r?.ledger_account_id;
}

export interface BankLeg {
  lineId: string;
  entryId: string;
  /** debit - credit, in the leg's own currency. */
  signedMinor: number;
  currency: string;
}

/** The legs of `entryIds` on `ledgerAccountId` (posted entries of this workspace), in insertion order. */
export function bankLegsOf(ctx: WorkspaceContext, ledgerAccountId: string, entryIds: readonly (string | null | undefined)[]): BankLeg[] {
  const ids = [...new Set(entryIds.filter((e): e is string => typeof e === 'string' && e.length > 0))];
  if (ids.length === 0) return [];
  const marks = ids.map(() => '?').join(', ');
  return ctx.store.db
    .prepare(
      `SELECT jl.id AS lineId, jl.entry_id AS entryId, jl.debit_minor - jl.credit_minor AS signedMinor, jl.currency AS currency
         FROM journal_line jl JOIN journal_entry e ON e.id = jl.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND jl.account_id = ? AND jl.entry_id IN (${marks})
        ORDER BY jl.rowid`,
    )
    .all(ctx.workspaceId, ledgerAccountId, ...ids) as BankLeg[];
}

/** The bank-leg ids of `entryIds` on the line's Bankkonto: what a booking or a match claims. */
export function bankLegIdsFor(ctx: WorkspaceContext, row: Pick<BankTxnRow, 'bank_account_id'>, entryIds: readonly (string | null | undefined)[]): string[] {
  const ledger = bankLedgerOfLine(ctx, row);
  return ledger === undefined ? [] : bankLegsOf(ctx, ledger, entryIds).map((l) => l.lineId);
}

// --- N03 (D183): the PROVENANCE of a booking ----------------------------------------------------------

/**
 * Which Buchungsregel proposed a booking, and whether the person changed it. `ruleChanged` is null exactly
 * when `proposedRuleId` is null. Computed by `ruleStats.ts` (`computeRuleProvenance`) BEFORE the booking
 * writes anything: once the booking's own entry sits on the bank ledger, rung (a) of the ladder would
 * propose matching it, so a read after the fact would answer the booking, not the proposal.
 */
export interface DecisionProvenance {
  proposedRuleId: string | null;
  ruleChanged: boolean | null;
}

/** The provenance bound for one line while its booking runs (`withDecisionProvenance`), or null. */
let boundProvenance: { workspaceId: string; bankTxnId: string; value: DecisionProvenance } | null = null;

/**
 * N03: run `body`, a booking of ONE line, with its provenance bound, so the ONE decision writer
 * (`writeLineLink`, through `insertDecision`) stamps it on the decision row AS IT IS INSERTED. The row is
 * immutable after the insert (`bank_line_decision_supersede_only`, and `..._provenance_frozen` for these
 * two columns), so the insert is the only moment. THE CHOKEPOINT, NOT AN ENUMERATION: `performBooking`
 * dispatches to eight booking paths, and binding here covers every one of them (and any future one) without
 * threading a value through each. Only a decision for THIS workspace and THIS line takes it; anything else
 * written meanwhile reads NULL. Synchronous and scoped (restored on return and on a throw), so it can never
 * leak into the next booking. A dry run binds nothing: what it writes is rolled back anyway.
 */
export function withDecisionProvenance<T>(ctx: WorkspaceContext, bankTxnId: string, value: DecisionProvenance, body: () => T): T {
  const outer = boundProvenance;
  boundProvenance = { workspaceId: ctx.workspaceId, bankTxnId, value };
  try {
    return body();
  } finally {
    boundProvenance = outer;
  }
}

/** N04: the channel bound for one line while an automatic booking of it runs (`withDecisionChannel`), or null. */
let boundChannel: { workspaceId: string; bankTxnId: string; channel: string } | null = null;

/**
 * N04 (D183): run `body`, an AUTOMATIC booking of ONE line, with its channel (`autobook:<ruleId>`) bound, so
 * the ONE decision writer stamps it on the decision row as it is inserted: the entry never reads as manual
 * (OR 957a: every automatic booking names its rule). The `withDecisionProvenance` chokepoint, scoped the same
 * way (this workspace, this line, restored on return and on a throw). Every booking outside it writes NULL.
 */
export function withDecisionChannel<T>(ctx: WorkspaceContext, bankTxnId: string, channel: string, body: () => T): T {
  const outer = boundChannel;
  boundChannel = { workspaceId: ctx.workspaceId, bankTxnId, channel };
  try {
    return body();
  } finally {
    boundChannel = outer;
  }
}

/** The channel bound for this decision's line, or null (a manual booking). */
function channelFor(ctx: WorkspaceContext, bankTxnId: string): string | null {
  const bound = boundChannel;
  if (bound === null || bound.workspaceId !== ctx.workspaceId || bound.bankTxnId !== bankTxnId) return null;
  return bound.channel;
}

/** The provenance bound for this decision's line, or the unknown pair. */
function provenanceFor(ctx: WorkspaceContext, bankTxnId: string): DecisionProvenance {
  const bound = boundProvenance;
  if (bound === null || bound.workspaceId !== ctx.workspaceId || bound.bankTxnId !== bankTxnId) return { proposedRuleId: null, ruleChanged: null };
  return bound.value;
}

function insertDecision(
  ctx: WorkspaceContext,
  linkId: string,
  input: WriteLineLinkInput,
  createdAt: string,
  superseded: { at: string; by: string; reason: string } | null,
): void {
  // N03: an ignore is no booking: its rule use is not counted (spec N03 §2), so it never carries provenance.
  const provenance: DecisionProvenance =
    input.state === 'booked' || input.state === 'matched' ? provenanceFor(ctx, input.bankTxnId) : { proposedRuleId: null, ruleChanged: null };
  const proposedRuleId = provenance.proposedRuleId;
  const ruleChanged = proposedRuleId === null || provenance.ruleChanged === null ? null : provenance.ruleChanged ? 1 : 0;
  // N04: only a booking carries a channel (an ignore is no booking).
  const channel = input.state === 'booked' || input.state === 'matched' ? channelFor(ctx, input.bankTxnId) : null;
  ctx.store.db
    .prepare(
      `INSERT INTO bank_line_decision
         (link_id, workspace_id, bank_txn_id, state, target_kind, entry_id, payment_id, journal_line_id,
          ignore_reason, note, remainder_mode, remainder_minor, accept_difference, difference_minor,
          created_by, created_at, superseded_at, superseded_by, supersede_reason, rule_id, contact_id,
          proposed_rule_id, rule_changed, channel)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      linkId,
      ctx.workspaceId,
      input.bankTxnId,
      input.state,
      input.targetKind,
      input.entryId ?? null,
      input.paymentId ?? null,
      input.journalLineId ?? null,
      input.ignoreReason ?? null,
      input.note ?? null,
      input.remainderMode ?? null,
      input.remainderMinor ?? null,
      input.acceptDifference === true ? 1 : 0,
      input.differenceMinor ?? null,
      ctx.actor,
      createdAt,
      superseded?.at ?? null,
      superseded?.by ?? null,
      superseded?.reason ?? null,
      input.ruleId ?? null,
      input.contactId ?? null,
      ruleChanged === null ? null : proposedRuleId,
      ruleChanged,
      channel,
    );
}

/**
 * Retire the line's active decision (spec §0 item 3): stamp `superseded_at`/`superseded_by`/
 * `supersede_reason`, never delete; its claims are released by the same stamp (trigger). Returns the
 * superseded link, or undefined when the line had none.
 */
export function supersedeActiveLink(ctx: WorkspaceContext, bankTxnId: string, reason: string | null): ActiveLink | undefined {
  const link = readActiveLink(ctx, bankTxnId);
  if (link === undefined) return undefined;
  ctx.store.db
    .prepare(
      `UPDATE bank_line_decision SET superseded_at = ?, superseded_by = ?, supersede_reason = ?
        WHERE workspace_id = ? AND link_id = ? AND superseded_at IS NULL`,
    )
    .run(ctx.clock.now(), ctx.actor, reason, ctx.workspaceId, link.linkId);
  // A41.3 re-cut v2 (D184, I-D): the undone decision no longer holds the line's receipt assignment.
  assignmentOnLineReopened(ctx, bankTxnId);
  return link;
}

/** How many decisions this line has had retired: the generation a fresh money key is derived with. */
export function lineGeneration(ctx: WorkspaceContext, bankTxnId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COUNT(*) AS n FROM bank_txn_link WHERE workspace_id = ? AND bank_txn_id = ?')
    .get(ctx.workspaceId, bankTxnId) as { n: number };
  return row.n;
}

// --- Which bank legs the lines already account for (critic A39-1/A39-2, A39R2-1) --------------------

/**
 * The bank LEGS (never whole entries) the live decisions account for, read from ONE place: the claim rows
 * (`bank_line_claim`), in one query (spec §4.6). Every pre-A39 link was adopted into decision and claim
 * rows by generation 8, whose references are declared, so G04's restore remaps them like every other row.
 * The guards and the proposals read it, so nothing is offered or accepted that the partial unique index
 * would refuse (critic A39R2-6).
 */
export interface ClaimedLegs {
  lineIds: Set<string>;
  /** Which bank line holds each claimed leg, for the refusal that names it. */
  holderOf: Map<string, string>;
}

export function claimedLegs(ctx: WorkspaceContext): ClaimedLegs {
  const rows = ctx.store.db
    .prepare('SELECT journal_line_id AS lineId, bank_txn_id AS txn FROM bank_line_claim WHERE workspace_id = ? AND released_at IS NULL')
    .all(ctx.workspaceId) as { lineId: string; txn: string }[];
  const lineIds = new Set<string>();
  const holderOf = new Map<string, string>();
  for (const r of rows) {
    lineIds.add(r.lineId);
    holderOf.set(r.lineId, r.txn);
  }
  return { lineIds, holderOf };
}

// --- The booking target (spec §4.3), shared by `book_bank_line` and the proposals ---------------------

/** What remains of a settlement that did not match the open amount exactly (spec §0.1 D-A39.2). */
/** `fee` (US-A14.13, D233): an invoice's shortfall booked as Bankspesen the payer's bank deducted. */
export const BANK_LINE_REMAINDER_MODES = ['leave_open', 'write_off', 'on_account', 'fee'] as const;
export type BankLineRemainderMode = (typeof BANK_LINE_REMAINDER_MODES)[number];

/**
 * D178 E3 (A39 §17.4): the leg's amount in the card transaction's currency. The leg's `amountMinor` stays
 * the CHF the bank booked for it; the pair fixes the EFFECTIVE rate, so the ledger matches the bank.
 */
export interface BankLineLegFx {
  currency: string;
  /** Positive minor units of `currency`. */
  amountMinor: number;
}

/** One leg of an `accounts` booking. `amountMinor` runs in the LINE's direction; negative runs against it. */
export interface BankLineLeg {
  accountId: string;
  amountMinor: number;
  taxCode?: string;
  description?: string;
  /** D178 E3: a counter-leg in the transaction currency (behind the `fx_counter_leg` acknowledgement). */
  fx?: BankLineLegFx;
  /**
   * D216 W3: the VAT the settlement feed STATES for this leg (positive Rappen), on a payout breakdown only
   * (`settlement` on the target): the booking books exactly this VAT, never one recomputed from the gross.
   */
  taxAmountMinor?: number;
  /**
   * A payout breakdown's proposal only: the settlement event this leg books (the feed's id), so a reader names the
   * part by its own event rather than by its amount. Read for display only: `book_bank_line` drops it when it reads
   * a target, and neither the plan's leg compare nor a target's signature reads it. Absent on the clearing leg.
   */
  eventId?: string;
}

/** D216 W3: the payout an `accounts` target books with all its parts (`settlement/payoutBreakdown.ts`). */
export interface BankLinePayoutRef {
  system: string;
  processor: string;
  payoutEventId: string;
  /** The plan the person saw; the booking re-plans and refuses `payout_breakdown_changed` when it differs. */
  planSha256: string;
  /**
   * D218: parts booked on another account (`settlement/payoutLegOverrides.ts`), by the leg's index in `legs`. D221:
   * a payout rule's proposal carries its kept account changes here (`settlement/payoutRule.ts`).
   */
  overrides?: readonly { leg: number; accountId: string; reason?: string }[];
}

/** D178 E3 (A39 §17.2): one document of a several-document settlement, and the cash applied to it. */
export interface BankLineAllocation {
  documentId: string;
  amountMinor: number;
}

/** D178 E3 (A39 §17.1): how a `contact` target books the money (the setting `bank.contact_booking_mode`). */
export const CONTACT_BOOKING_MODES = ['guthaben', 'anzahlung'] as const;
export type ContactBookingMode = (typeof CONTACT_BOOKING_MODES)[number];

/** D178 E3: which side of the books a contact booking is on (A14's `COUNTERPARTY_KINDS`). */
export const CONTACT_COUNTERPARTY_KINDS = ['customer', 'supplier'] as const;
export type ContactCounterpartyKind = (typeof CONTACT_COUNTERPARTY_KINDS)[number];

export type BookBankLineTarget =
  | {
      kind: 'open_item';
      /**
       * An issued invoice (a credit line) or a posted vendor bill (a debit line). Exactly one of
       * `documentId` and `allocations` is given (`validateTarget` refuses both or neither).
       */
      documentId?: string;
      /**
       * D178 E3 (A39 §17.2): several invoices (a credit line) or several vendor bills (a debit line) of ONE
       * contact, each with the cash applied to it, in ONE A14 payment. Cash left over parks as a Guthaben
       * only with `remainder: 'on_account'`; `write_off` forgives the principal left on partly paid invoices.
       */
      allocations?: BankLineAllocation[];
      remainder?: BankLineRemainderMode;
      writeOffAccountId?: string;
    }
  | {
      /** D178 E3 (A39 §17.1): bexio's "Kundenbuchung", a line booked to a contact with no document. */
      kind: 'contact';
      contactId: string;
      counterpartyKind?: ContactCounterpartyKind;
      /** Override of `bank.contact_booking_mode` for this line; a differing mode needs `overrideReason`. */
      mode?: ContactBookingMode;
      overrideReason?: string;
      /**
       * A refund of a Guthaben whose receipt VAT was declared (owner, 21.10.2026): correct that VAT
       * (`reverse`) or keep it (`keep`). Defaults from `bank.anzahlung_vat_refund`; required when it is `refuse`.
       */
      refundVat?: 'reverse' | 'keep';
      /** D178 E3: a refund larger than the contact's open Guthaben books only when the call states it. */
      beyondGuthaben?: boolean;
    }
  | {
      /** D178 E3 (A39 §17.3): settle approved expense claims through E02's reimbursement path. */
      kind: 'expense_claims';
      claimIds: string[];
    }
  | { kind: 'payment_batch'; batchId: string }
  | {
      kind: 'existing_entry';
      entryId: string;
      /** Link although the amounts differ (the difference is recorded and shown in the balance). */
      acceptDifference?: boolean;
      /** Why the difference is accepted: REQUIRED with `acceptDifference: true` (critic A39-12). */
      differenceReason?: string;
    }
  | {
      kind: 'accounts';
      legs: BankLineLeg[];
      /**
       * D175 (A39 §14.2): route the whole booking through this Durchlaufkonto: the bank leg against it for
       * the line amount, and it against each leg (with the leg's VAT), in ONE entry, so it nets to zero.
       */
      viaAccountId?: string;
      /** D178 E3 (A39 §17.4): the caller's acknowledgement of the `fx_counter_leg` consequence. */
      acknowledgeFx?: boolean;
      /**
       * D216 W3: a processor payout booked with all its parts. The legs are the plan's (`planPayout`), the
       * booking re-plans, books the members' own lines with their stated VAT, and marks the members it booked
       * handled outside the import in the same transaction.
       */
      settlement?: BankLinePayoutRef;
    }
  | {
      /**
       * D175 (A39 §14.2): book by a Buchungsregel. The engine expands it (`expandRule`, bankBooking.ts) into
       * an `accounts` target BEFORE validation: each asked leg takes its amount from `asks` (keyed by the
       * leg's index in the recipe, positive Rappen, in the line's direction unless the leg runs `against`
       * it), the rest leg takes the line amount minus the others. The decision is stored as `accounts`.
       */
      kind: 'rule';
      standardId: string;
      asks: Record<string, number>;
    };

/** A target `performBooking` books: a `rule` target is expanded to `accounts` before it gets there. */
export type BookableBankLineTarget = Exclude<BookBankLineTarget, { kind: 'rule' }>;

export const BOOK_BANK_LINE_TARGET_KINDS = ['open_item', 'payment_batch', 'existing_entry', 'accounts', 'rule', 'contact', 'expense_claims'] as const;
