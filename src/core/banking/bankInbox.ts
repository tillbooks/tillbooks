/**
 * A39, the bank inbox read and the balance line (spec §2, §4.5, L4): every line of every statement in
 * one list, each with its one state and its decision or its proposal; per Bankkonto three numbers; and
 * G22's "Bank abgestimmt" per period.
 *
 * THE BALANCE IS THREE NUMBERS (spec L4). At the latest statement date:
 *
 *   differenceMinor = bankBalanceMinor - ledgerBalanceMinor - openSumMinor
 *
 * the statement's closing balance, the linked ledger account's balance that day, and the signed sum of
 * the lines still open up to that day. Nothing else is explained away: an ignored line whose money is
 * not on the books, an entry no line backs, an accepted difference, and a line matched to an entry dated
 * after the statement all simply show as a difference (the last one until the next statement, C18).
 *
 * Signs: a line's signed amount is + for money in, - for money out; the ledger is debit - credit on the
 * bank asset account. FOREIGN CURRENCY IS JUDGED IN ITS OWN CURRENCY (D-A39.6): a EUR statement against
 * the EUR movement on the linked account, never a converted base figure.
 *
 * Pure reads, §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalId, optionalText, optionalDate } from '../ledger/inputGuards.js';
import { applySavedView } from '../customization/views.js';
import { entryTextFor } from '../settlement/entryText.js';
import { linesSaidNoPayout } from '../settlement/payoutPairs.js';
import { payoutBookingModeOf } from '../settlement/payoutBreakdown.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { answeredSetting, getSetting } from '../settings/settings.js';
import { BANK_BATCHABLE_VERBS, BANK_LINE_STATES, LINE_STATE_EXPR, LINE_STATE_JOINS, readActiveLink, signedAmountOf } from './bankLines.js';
import type { BankLineState, BankTxnDetailRow, BankTxnRow } from './bankLines.js';
import { lineCounterpartyOf, proposalContext, proposeForLine, standardsOf } from './bankProposals.js';
import type { DerivedCounterpartyKind } from './derivedCounterparty.js';
import { liveRulesIndex, readRuleRow, resolveFollowUp, standardKeyOfLine } from './bankStandards.js';
import type { BankLineProposal, BankProposalParams, BankProposalReason, BankProposalTarget } from './bankProposals.js';
import { IS_HEAD } from '../files/head.js';
import { STATEMENT_COVERS_SQL, receiptFilesOf } from '../files/entryReceipts.js';
/** Re-exported: the inbox was this rule's first home, and its suites read it here. */
export { STATEMENT_COVERS_SQL } from '../files/entryReceipts.js';
import { readLineFactsMap } from './statementFacts.js';
import type { BankLineFacts } from './statementFacts.js';
import { BELEG_READ_CAPABILITY, OHNE_BELEG_SQL, belegMatchContext, holdsRead } from './belegMatch.js';
import type { BelegCandidateGroup } from './belegMatch.js';
import { belegAssignmentView, newVersionOriginOf, newVersionToAssignView } from './belegAssignment.js';
import type { BelegAssignmentView } from './belegAssignment.js';
import { bookedLegsOf, bookedVatOf, computedVatOf, entrySelfAssessed, evidenceContext, evidenceForBooking, receiptVatCheck, receiptVatViewOf, targetSelfAssessed, withVatComparisons } from './belegEvidence.js';
import type { EvidenceContext, ReceiptVatView, VatCheck, VorschlagEvidence } from './belegEvidence.js';
import { attachReceiptVat, receiptVatContext, withReceiptReader } from './receiptVat.js';
import { DUPLICATE_PENDING_SQL, readDuplicateCandidatesMap, readDuplicateDecisionMap, readPossibleDuplicateMap } from './statementDedupe.js';
import type { DuplicateCandidateView, DuplicateDecisionView, DuplicateFlag } from './statementDedupe.js';
import { BANK_LINE_WRAPPERS, bankLineViewOf } from './camtReconcile.js';

// --- Views ---------------------------------------------------------------------------------------

export type BankInboxDecision = {
  linkId: string;
  targetKind: string;
  entryId: string | null;
  paymentId: string | null;
  ignoreReason: string | null;
  note: string | null;
  remainderMode: string | null;
  remainderMinor: number | null;
  differenceMinor: number | null;
  decidedBy: string | null;
  decidedAt: string;
  /** D175/D176: the Buchungsregel the line was booked or ignored by, when the decision names one; else null. */
  ruleId: string | null;
  /**
   * D178 E3 (A39 §17.6): the contact a `contact` target booked the line to, else null. Always present on
   * the engine's answer; optional in the type only so a surface's own fixtures may leave it out.
   */
  contactId?: string | null;
  /**
   * N03 (D183): the Buchungsregel whose proposal stood on the line when it was booked, and whether the booking
   * differed from it (both null for no rule, an ignore, and a booking made before N03). Optional in the type
   * only so a surface's own fixtures may leave them out.
   */
  proposedRuleId?: string | null;
  ruleChanged?: boolean | null;
};

export type BankInboxLine = {
  bankTxnId: string;
  bankAccountId: string;
  statementId: string;
  state: BankLineState;
  bookingDate: string | null;
  valueDate: string | null;
  /** Signed: + money in, - money out. */
  amountMinor: number;
  currency: string;
  creditDebit: 'CRDT' | 'DBIT';
  reversal: boolean;
  counterparty: { name: string | null; iban: string | null };
  /**
   * D188 (A39 §21): the counterparty TILL read from the line's text when the bank stated none (a card
   * merchant, the account's own bank for a fee line), else null. `counterparty` stays what the bank stated.
   * The engine always sets it; optional in the type so a reader built before D188 (a Studio fixture) still fits.
   */
  derivedCounterparty?: { kind: DerivedCounterpartyKind; label: string } | null;
  remittance: { text: string | null; referenceKind: string; referenceValue: string | null; endToEndId: string | null };
  entryRef: string | null;
  creditId: string | null;
  /** The decision behind a booked, matched or ignored line; null on an open one. */
  decision: BankInboxDecision | null;
  /** Only for an `open` line. */
  proposal: BankLineProposal | null;
  /**
   * D142 (A39 §11): how an OPEN line stands for the person, the one definition the Studio's facets and
   * the Übersicht band share (`attentionOf`). Null on a decided line.
   */
  attention: BankLineAttention | null;
  /** D142: current file versions linked to the line, plus the receipts of the entry its decision booked (`receiptFilesOf`). */
  receiptCount: number;
  /** D142: booked to accounts (`targetKind: 'accounts'`) and no receipt anywhere: the "Ohne Beleg" facet. */
  needsReceipt: boolean;
  /**
   * D167 (A39 §13.1), D175 (§14.3): the Buchungsregel the line's proposal used, else the first (newest) live
   * rule for the line's counterparty key and direction, whether or not the proposal used it (a stronger rung
   * may have spoken, or the rule went stale), so the ★ shows filled. Null when the line has no counterparty
   * or no rule is set.
   */
  standardId: string | null;
  /** D175: every live rule for the line's counterparty key and direction, newest first (empty when none). */
  ruleIds: string[];
  /**
   * D176 (A39 §15.3): the next step. Once the line is booked or ignored BY a Buchungsregel that names a
   * follow-up Vorlage, that Vorlage (while one is live under its name); null otherwise, and always on an
   * open line.
   */
  followUp: { standardId: string; label: string } | null;
  /**
   * D177 (A39 §16.1): the newest PENDING agent Vorschlag (`agent_action` id) of a bank-line verb naming this
   * line, or null. One per line since D177 (a new draft supersedes the older); a book drafted earlier may
   * hold two, and this is the one to show.
   */
  vorschlagActionId: string | null;
  /**
   * D178 (A39 §19, A20 §11.1): what the statement says about the movement beyond its booked fact: the bank
   * code with its SIX label (en, de-CH), the bank texts as separate facts (`bankText`, `additionalInfo`,
   * `entryInfo`), the references, the instructed amount, the exchange (the bank's rate and the effective
   * rate), the charges and the derived fee. Null for a line imported before facts were recorded. The
   * engine always sets it; optional in the type only so a Studio fixture written before it still holds.
   */
  facts?: BankLineFacts | null;
  /**
   * D178 point 19 (A20 §11.4, the E2 re-cut): why this line waits for the person's answer, and the stored
   * line it most likely is: `shared_reference`, `same_movement` (matched one to one on a covered day),
   * `same_date`, `near_date`, or `covered_period_new_line` (on a fully covered day and matching nothing, so
   * `bankTxnId` is null). Null when nothing flags the line. The person decides: "Duplikat" or "Kein Duplikat".
   * Optional in the type only so a Studio fixture written before it still holds.
   */
  /**
   * A42 section 19: `none` while the line is open and a person called it no payout of a payment provider
   * (`answer_bank_line_payout`, taken back with answer `ask`); null otherwise. Optional for older Studio fixtures.
   */
  payoutAnswer?: 'none' | null;
  possibleDuplicateOf?: DuplicateFlag | null;
  /**
   * D178 point 19 (owner, A20 §11.4): EVERY stored line of another format this line may be (the nearest
   * first): its id, why it is named, its format (`camt`, `mt940`, `csv`), its date and its signed amount.
   * Empty when nothing resembled the line. Optional in the type only for Studio fixtures written before it.
   */
  possibleDuplicates?: DuplicateCandidateView[];
  /**
   * D178 point 19: true while the line is open, flagged, and not decided "Kein Duplikat": the person
   * decides with `resolve_possible_duplicate` (duplicate | distinct). Until then the line is never `sure`
   * and `book_bank_line` refuses it (`duplicate_decision_pending`).
   */
  needsDuplicateDecision?: boolean;
  /** D178 point 19: the person's latest answer on the flag (who, when), or null. */
  duplicateDecision?: DuplicateDecisionView | null;
  /**
   * A41.1 (D184): the captured receipts that fit the line, as candidate groups (one vendor, one amount: an
   * invoice and its receipt are one group), nearest first. Computed for an open debit line and for a booked
   * one that lacks its receipt (`needsReceipt`); empty otherwise and under `belege.match_mode = off`. A
   * suggestion only: `book_bank_line attach:[{fileId}]` (open) or `files_link` (booked) attaches it. The
   * engine always sets it; optional in the type only for Studio fixtures written before it.
   */
  belegCandidates?: BelegCandidateGroup[];
  /**
   * A41.2 (D184): on an open line whose newest pending Vorschlag is a `book_bank_line`, the engine's evidence
   * for it (the same object `list_drafted_actions` carries as `evidence`); null otherwise. Optional in the
   * type only for Studio fixtures written before it.
   */
  vorschlagEvidence?: VorschlagEvidence | null;
  /**
   * A41.6 (D184 point 5): may the pick bar's bulk Buchen take this open line (`isBulkBookable`)? A line with
   * a pending Vorschlag is taken by approving it. False on a decided line. Optional in the type only for
   * Studio fixtures written before it.
   */
  bulkBookable?: boolean;
  /**
   * A41.3 re-cut v2 (D184, I-A): the line's ACTIVE receipt assignment (the engine's unique pairing or a
   * person's "Anhängen", `assign_beleg`), the one input the autobook receipt verdict reads; null when it has
   * none. I-E: always null for a seat that may not read receipts and bank lines. Optional in the type only for
   * Studio fixtures written before it.
   */
  belegAssignment?: BelegAssignmentView | null;
  /**
   * A41.3 follow-ups ("Neue Version, bitte zuordnen"): on an open line with no active assignment, the new version
   * of a receipt a person replaced under `belege.assigned_move = move` (`files_new_version`): it stays filed on the
   * line with no capture and no assignment, and the line waits for a person to assign it (`assign_beleg_file`).
   * Null otherwise. I-E: always null for a seat that may not read receipts and bank lines. Optional in the type
   * only for Studio fixtures written before it.
   */
  newVersionToAssign?: { fileId: string } | null;
  /**
   * Critic A41.3 follow-ups r1 F1: where the marked version's bytes came from, `person` or `machine` (an agent's
   * version a person approved, or an unknown origin); null without a mark. A machine's version is captured as a
   * machine intake by its "Zuordnen", so its figures need "Zahlen bestätigen". Optional for Studio fixtures.
   */
  newVersionOrigin?: 'person' | 'machine' | null;
  /**
   * A41.8 (D193): how the line's receipt VAT (its assigned or filed receipt, else its single candidate) stands beside
   * what the booking books: `match`, `differs`, `unread` (the receipt's figures are below
   * `belege.autobook_figure_trust`) or `none` (no receipt, a silent one, nothing comparable). The engine always sets
   * it; optional in the type only for Studio fixtures written before it.
   */
  vatCheck?: VatCheck;
  /** A41.8: the receipt behind `vatCheck` and its figures, or null (and for a seat that may not read receipts). */
  receiptVat?: ReceiptVatView | null;
};

// --- D142: the attention facets and the receipts (A39 §11) --------------------------------------------

/** How an open line stands for the person (§H-ENUM, single point; mirrored by the Studio). */
export const BANK_LINE_ATTENTIONS = ['needs', 'sure', 'learned'] as const;
export type BankLineAttention = (typeof BANK_LINE_ATTENTIONS)[number];

/**
 * The bank-line verbs a pending agent Vorschlag can carry. The A20 wrappers (`create_entry_for_txn`,
 * `confirm_match`) decide one line by `bankTxnId` too (18.11.2026 finding): their line is spoken for, so it is
 * not counted again among the lines to book.
 */
const LINE_VERBS = ['book_bank_line', 'ignore_bank_line', 'reopen_bank_line', 'resolve_possible_duplicate', 'create_entry_for_txn', 'confirm_match'] as const;

/** The lines a PENDING agent Vorschlag names (A35's queue): a person decides those, never the pick bar. */
export function vorschlagLineIds(ctx: WorkspaceContext): Set<string> {
  return new Set(newestVorschlagByLine(ctx).keys());
}

/**
 * D177 (A39 §16.1): per line, the NEWEST pending bank-line Vorschlag naming it (its `agent_action` id). Since
 * D177 a new draft supersedes the older ones of its line, so there is one; a book drafted before that build
 * may still hold two, and this names the one a surface shows. Tenant-bound.
 */
export function newestVorschlagByLine(ctx: WorkspaceContext): Map<string, string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, payload_json FROM agent_action
        WHERE workspace_id = ? AND status = 'pending' AND action_tool IN (${LINE_VERBS.map(() => '?').join(', ')})
        ORDER BY created_at, rowid`,
    )
    .all(ctx.workspaceId, ...LINE_VERBS) as { id: string; payload_json: string }[];
  const newest = new Map<string, string>();
  for (const r of rows) {
    try {
      const payload = JSON.parse(r.payload_json) as { bankTxnId?: unknown };
      if (typeof payload.bankTxnId === 'string' && payload.bankTxnId.length > 0) newest.set(payload.bankTxnId, r.id);
    } catch {
      // An unreadable payload names no line.
    }
  }
  return newest;
}

/**
 * Can the proposal's target be booked exactly as it stands? The engine twin of the Studio's `isBookable`:
 * an accounts booking needs at least one leg, an account and a non-zero amount on every leg, and legs
 * summing to the line. D204: an accepted difference needs no reason (critic A39-12 kept the explicit accept).
 */
export function isProposalBookable(absAmountMinor: number, target: BankProposalTarget | null, reasonCode?: BankProposalReason): boolean {
  if (target === null) return false;
  // D176: a "Nicht buchen" proposal is decided as it stands (`ignore_bank_line` with its reason and note).
  if (target.kind === 'ignore') return true;
  // D175: a Buchungsregel target waits for its asked amounts. The ladder proposes it with NO amount filled,
  // so it is never bookable as proposed and the bulk button never books it; an ask that is not a positive
  // amount is not filled either. (Whether EVERY ask is filled needs the rule: `book_bank_line` refuses
  // `ask_missing` for the rest.) D177: the ONE exception is a `rule_computed` proposal, whose every unknown
  // the engine computes from the line, so its `asks: {}` IS complete (the ladder makes such a proposal
  // `check` whenever the booking would refuse it as it stands).
  if (target.kind === 'rule') {
    const asks = Object.values(target.asks);
    if (asks.length === 0) return reasonCode === 'rule_computed';
    return asks.every((v) => Number.isSafeInteger(v) && v > 0);
  }
  if (target.kind === 'existing_entry') return true;
  if (target.kind !== 'accounts') return true;
  if (target.legs.length === 0 || target.legs.some((l) => l.accountId === '' || l.amountMinor === 0)) return false;
  return target.legs.reduce((sum, l) => sum + l.amountMinor, 0) === absAmountMinor;
}

/**
 * THE ONE DEFINITION of "needs you" and "sure" (A39 §11): `sure` when the proposal is `sure`, bookable as
 * it stands and no pending Vorschlag names the line (what "Alle sicheren buchen" may send); `learned` when
 * the proposal is `learned` and no Vorschlag names it; `needs` for everything else.
 */
export function attentionOf(proposal: BankLineProposal | null, absAmountMinor: number, hasVorschlag: boolean): BankLineAttention {
  if (hasVorschlag || proposal === null) return 'needs';
  if (proposal.certainty === 'sure') return isProposalBookable(absAmountMinor, proposal.target, proposal.reasonCode) ? 'sure' : 'needs';
  if (proposal.certainty === 'learned') return 'learned';
  return 'needs';
}

/**
 * A41.6 (D184 point 5), THE ONE DEFINITION of what the pick bar's bulk Buchen may take, beside `attentionOf`
 * (which keeps its meaning for the facets and the Übersicht band). A line with no pending Vorschlag: a `sure`
 * proposal bookable as it stands, or a `learned` history proposal whose count of equal earlier bookings
 * (`reasonParams.count`) reaches `bank.bulk_learned_min` and is bookable as it stands. A line a pending
 * book Vorschlag names: only its A41.2 evidence decides (the agent's target agrees with the engine and the
 * evidence is `sure`, or `learned` at or above the threshold), and the bulk then approves that Vorschlag.
 * `minLearned` is null while the ask-first setting is unanswered, or 0 ("Nur sichere"): learned never bulks.
 * `check` never bulks. N04 autobook keeps its own `sure`-only gate: a bulk is a person's click.
 */
export function isBulkBookable(
  proposal: BankLineProposal | null,
  absAmountMinor: number,
  vorschlag: { evidence: VorschlagEvidence | null } | null,
  minLearned: number | null,
): boolean {
  const learnedOk = (certainty: string, params: BankProposalParams, reasonCode: BankProposalReason): boolean => {
    if (certainty !== 'learned' || reasonCode !== 'history' || minLearned === null || minLearned <= 0) return false;
    const count = params['count'];
    return typeof count === 'number' && count >= minLearned;
  };
  if (vorschlag !== null) {
    const ev = vorschlag.evidence;
    if (ev === null || !ev.agrees) return false;
    return ev.certainty === 'sure' || learnedOk(ev.certainty, ev.engine.reasonParams, ev.engine.reasonCode);
  }
  if (proposal === null) return false;
  if (proposal.certainty === 'sure') return isProposalBookable(absAmountMinor, proposal.target, proposal.reasonCode);
  return learnedOk(proposal.certainty, proposal.reasonParams, proposal.reasonCode) && isProposalBookable(absAmountMinor, proposal.target, proposal.reasonCode);
}

/** Current file versions linked to the line itself. The receipts of the entry it booked come from `receiptFilesOf`. */
const LINE_FILES_SQL = `SELECT f.id FROM stored_file f
   WHERE f.workspace_id = ? AND ${IS_HEAD('f')} AND f.entity_kind = 'bank_txn' AND f.entity_id = ?`;

/** Per Bankkonto (and in total): what the Übersicht band counts, from the inbox's own definitions. */
export interface BankInboxAttentionCounts {
  open: number;
  needs: number;
  sure: number;
  learned: number;
  noReceipt: number;
  /** The open lines' money in and money out, each a positive sum in the account's currency. */
  inMinor: number;
  outMinor: number;
  /**
   * D150: of the `needs` lines, those a pending Vorschlag already names. The hub counts those in
   * `agent_action`, so `bank_lines_waiting` subtracts them and no line is counted twice.
   */
  vorschlag: number;
  /** D150: the earliest booking (else value) date among the `needs` lines not named by a Vorschlag, or null. */
  oldestWaiting: string | null;
}

/**
 * D142: the band's counts, by the SAME rules the inbox lines carry (`attentionOf`, `needsReceipt`), over
 * EVERY open line rather than a page, per Bankkonto and in total. `bankAccountId` narrows to one account.
 */
export function bankInboxAttention(
  ctx: WorkspaceContext,
  input: { bankAccountId?: string } = {},
): { total: BankInboxAttentionCounts; byAccount: Map<string, BankInboxAttentionCounts> } {
  const zero = (): BankInboxAttentionCounts => ({ open: 0, needs: 0, sure: 0, learned: 0, noReceipt: 0, inMinor: 0, outMinor: 0, vorschlag: 0, oldestWaiting: null });
  const total = zero();
  const byAccount = new Map<string, BankInboxAttentionCounts>();
  const bucket = (id: string): BankInboxAttentionCounts => {
    let b = byAccount.get(id);
    if (b === undefined) {
      b = zero();
      byAccount.set(id, b);
    }
    return b;
  };
  const scope = input.bankAccountId !== undefined ? 'AND t.bank_account_id = ?' : '';
  const params = input.bankAccountId !== undefined ? [ctx.workspaceId, input.bankAccountId] : [ctx.workspaceId];
  const open = ctx.store.db
    .prepare(
      `SELECT t.*, d2.counterparty_name, d2.counterparty_iban, d2.remittance_text, d2.end_to_end_id
         FROM bank_txn t ${LINE_STATE_JOINS('t')}
         LEFT JOIN bank_txn_detail d2 ON d2.workspace_id = t.workspace_id AND d2.bank_txn_id = t.id
        WHERE t.workspace_id = ? ${scope} AND ${LINE_STATE_EXPR('t')} = 'open'`,
    )
    .all(...params) as (BankTxnRow & BankTxnDetailRow)[];
  if (open.length > 0) {
    // A41.8 (critic r1, bulk safety): the band counts a line as the list shows it, the receipt's cap included.
    const pc = withReceiptReader(ctx, proposalContext(ctx));
    const named = vorschlagLineIds(ctx);
    for (const r of open) {
      const detail: BankTxnDetailRow = {
        counterparty_name: r.counterparty_name,
        counterparty_iban: r.counterparty_iban,
        remittance_text: r.remittance_text,
        end_to_end_id: r.end_to_end_id,
      };
      const hasVorschlag = named.has(r.id);
      const attention = attentionOf(proposeForLine(ctx, pc, r, detail), Math.abs(r.amount_minor), hasVorschlag);
      const lineDate = r.booking_date ?? r.value_date ?? null;
      for (const b of [total, bucket(r.bank_account_id)]) {
        b.open += 1;
        b[attention] += 1;
        if (attention === 'needs' && hasVorschlag) b.vorschlag += 1;
        if (attention === 'needs' && !hasVorschlag && lineDate !== null && (b.oldestWaiting === null || lineDate < b.oldestWaiting)) b.oldestWaiting = lineDate;
        if (r.credit_debit === 'CRDT') b.inMinor += r.amount_minor;
        else b.outMinor += r.amount_minor;
      }
    }
  }
  const missing = ctx.store.db
    .prepare(
      `SELECT t.bank_account_id AS a, COUNT(*) AS n
         FROM bank_txn t
         JOIN bank_line_decision d ON d.workspace_id = t.workspace_id AND d.bank_txn_id = t.id AND d.superseded_at IS NULL
        WHERE t.workspace_id = ? ${scope} AND ${OHNE_BELEG_SQL('t', 'd', STATEMENT_COVERS_SQL('d.entry_id', 't.bank_account_id', 't.workspace_id'))}
        GROUP BY t.bank_account_id`,
    )
    .all(...params) as { a: string; n: number }[];
  for (const m of missing) {
    total.noReceipt += m.n;
    bucket(m.a).noReceipt += m.n;
  }
  return { total, byAccount };
}

/** The balance line of ONE Bankkonto at its latest statement (spec L4): three numbers and their gap. */
export type BankAccountBalance = {
  bankAccountId: string;
  name: string;
  iban: string;
  currency: string;
  ledgerAccountId: string;
  /** False when the bank and the books cannot be compared here; `reason` says why. */
  judgeable: boolean;
  reason: 'no_statement' | 'no_balance' | 'currency_differs' | null;
  statementId: string | null;
  statementDate: string | null;
  bankBalanceMinor: number | null;
  ledgerBalanceMinor: number | null;
  /** The lines still open up to the statement date: how many, and their signed sum. */
  openCount: number;
  openSumMinor: number;
  /** bank - ledger - open: zero when bank and books agree. */
  differenceMinor: number | null;
  /**
   * Where bank and books stood when the feed STARTS (the audit of 16.10.2026): the earliest dated
   * statement's opening balance against the linked account's balance the day before it. A raw fact
   * beside the identity, never a term of it; `gapMinor` = bank - ledger, the difference's own sign.
   *
   * A gap here is NOT by itself a fault (critic, same day): an opening entry dated on the first
   * statement's day, or a payment the books date a day before the bank books it, reads as a gap and is
   * cancelled out from the first statement on. With a continuous statement chain, differenceMinor =
   * gapMinor + whatever arose after the start, so the WHOLE difference lies before the feed exactly when
   * gapMinor equals differenceMinor: a book migrated with a history the feed never saw (the books end
   * before the first imported statement, the movements between are in neither the books nor the bank
   * list). Only that case is said to a person. Null when the account cannot be judged, or no dated
   * statement up to the judged one carries an opening balance in the account's currency.
   */
  start: BankAccountStart | null;
};

export type BankAccountStart = {
  /** The earliest statement's first day: the books are read up to the day before. */
  date: string;
  bankMinor: number;
  ledgerMinor: number;
  gapMinor: number;
};

interface AccountRow {
  id: string;
  name: string;
  iban: string;
  currency: string;
  ledger_account_id: string;
  opening_entry_id: string | null;
  archived: number;
}

interface StatementRow {
  id: string;
  to_date: string | null;
  closing_balance_minor: number | null;
  balance_currency: string | null;
  imported_at: string;
}

/** The linked account's balance at `asOf`, in the Bankkonto's own currency (D-A39.6). */
export function ledgerBalanceInAccountCurrency(ctx: WorkspaceContext, account: Pick<AccountRow, 'ledger_account_id' | 'currency'>, asOf: string): number {
  const base = baseCurrencyOf(ctx);
  const params = [ctx.workspaceId, account.ledger_account_id, asOf];
  if (account.currency === base) {
    return (ctx.store.db.prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
    ).get(...params) as { net: number }).net;
  }
  // Foreign journal entries already carry their own amounts. Settlements instead
  // post in base currency. Count the cash with the sign and date of each posting,
  // including a reversal dated before the payment. CROSS JOIN and the unary plus fix the order (payment, entry, line):
  // without statistics SQLite would pair every line of the account with every payment.
  return (ctx.store.db.prepare(
    `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) + (
       SELECT COALESCE(SUM(CASE WHEN pl.debit_minor > 0 THEN p.amount_minor ELSE -p.amount_minor END), 0)
         FROM payment p CROSS JOIN journal_entry pe ON pe.workspace_id = p.workspace_id
              AND pe.id IN (p.journal_entry_id, p.reversal_entry_id)
         CROSS JOIN journal_line pl ON pl.entry_id = pe.id AND +pl.account_id = p.bank_account_id
        WHERE p.workspace_id = ? AND p.bank_account_id = ? AND pe.date <= ? AND p.currency = ?
          AND pe.status = 'posted' AND pl.currency <> p.currency
     ) AS net
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ? AND l.currency = ?`,
  ).get(...params, account.currency, ...params, account.currency) as { net: number }).net;
}

/**
 * The cash of the payments (and of their reversals) that post on `ledgerAccountIds` after `after` and up to `until`, in
 * `currency`, one row per entry: what the foreign lines of the journal do not show, because a payment posts in the
 * book's base currency. The same rows `ledgerBalanceInAccountCurrency` counts into the balance.
 * `description` is the entry's text as this reader may see it. §H-TENANT.
 */
export function paymentCashBetween(
  ctx: WorkspaceContext,
  ledgerAccountIds: readonly string[],
  currency: string,
  after: string,
  until: string,
): { entryId: string; date: string; description: string | null; amount: number }[] {
  if (ledgerAccountIds.length === 0) return [];
  const textFor = entryTextFor(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT pe.id AS entryId, pe.date AS date, pe.description AS description,
              SUM(CASE WHEN pl.debit_minor > 0 THEN p.amount_minor ELSE -p.amount_minor END) AS amount
         FROM payment p
         CROSS JOIN journal_entry pe ON pe.workspace_id = p.workspace_id AND pe.id IN (p.journal_entry_id, p.reversal_entry_id)
         CROSS JOIN journal_line pl ON pl.entry_id = pe.id AND +pl.account_id = p.bank_account_id
        WHERE p.workspace_id = ? AND p.currency = ? AND pl.currency <> p.currency AND pe.status = 'posted'
          AND pe.date > ? AND pe.date <= ? AND p.bank_account_id IN (${ledgerAccountIds.map(() => '?').join(', ')})
        GROUP BY pe.id, pe.date, pe.description`,
    )
    .all(ctx.workspaceId, currency, after, until, ...ledgerAccountIds) as { entryId: string; date: string; description: string | null; amount: number }[];
  return rows.map((r) => ({ ...r, description: textFor(r.entryId, r.description) }));
}

/**
 * The date a line counts on (critic A39-5): its BOOKING date, else its value date. A camt.053 closing
 * balance (CLBD) is a booked balance, so a line booked on the statement's last day and valued the next is
 * inside that balance, and it is in the period it was booked in; the value date is a ranking signal only.
 */
const LINE_DATE = (t: string): string => `COALESCE(${t}.booking_date, ${t}.value_date, substr(${t}.created_at, 1, 10))`;

/** True for a line booked to accounts that holds no receipt, on itself or its entry, and whose voucher is not the statement. */
const NO_RECEIPT_SQL = (t: string): string =>
  `(${LINE_STATE_EXPR(t)} = 'booked' AND EXISTS (
      SELECT 1 FROM bank_line_decision nr WHERE nr.workspace_id = ${t}.workspace_id AND nr.bank_txn_id = ${t}.id AND nr.superseded_at IS NULL
         AND ${OHNE_BELEG_SQL(t, 'nr', STATEMENT_COVERS_SQL('nr.entry_id', `${t}.bank_account_id`, `${t}.workspace_id`))}))`;

/**
 * The receipts of a span of booking days (G22 §11.5, the closing step Belege): the lines that need one, and those that
 * lack it. `missing` is exactly what `list_bank_inbox` counts under the facet `no_receipt`. §H-TENANT.
 */
export function receiptCoverage(ctx: WorkspaceContext, from: string, to: string): { needed: number; missing: number } {
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS needed, COALESCE(SUM(CASE WHEN ${NO_RECEIPT_SQL('t')} THEN 1 ELSE 0 END), 0) AS missing
         FROM bank_txn t ${LINE_STATE_JOINS('t')}
        WHERE t.workspace_id = ? AND ${LINE_DATE('t')} >= ? AND ${LINE_DATE('t')} <= ? AND ${LINE_STATE_EXPR('t')} = 'booked'
          AND EXISTS (SELECT 1 FROM bank_line_decision d WHERE d.workspace_id = t.workspace_id AND d.bank_txn_id = t.id AND d.superseded_at IS NULL
                         AND d.target_kind = 'accounts' AND NOT ${STATEMENT_COVERS_SQL('d.entry_id', 't.bank_account_id', 't.workspace_id')})`,
    )
    .get(ctx.workspaceId, from, to) as { needed: number; missing: number };
  return row;
}

/** The balance line of ONE account as of `asOf` (default: its latest statement), spec L4. */
export function accountBalance(ctx: WorkspaceContext, account: AccountRow, asOf?: string): BankAccountBalance {
  const shell: BankAccountBalance = {
    bankAccountId: account.id,
    name: account.name,
    iban: account.iban,
    currency: account.currency,
    ledgerAccountId: account.ledger_account_id,
    judgeable: false,
    reason: null,
    statementId: null,
    statementDate: null,
    bankBalanceMinor: null,
    ledgerBalanceMinor: null,
    openCount: 0,
    openSumMinor: 0,
    differenceMinor: null,
    start: null,
  };
  const statements = ctx.store.db
    .prepare(
      `SELECT id, to_date, closing_balance_minor, balance_currency, imported_at FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND last_page_ind = 1
          ${asOf !== undefined ? "AND COALESCE(to_date, substr(imported_at, 1, 10)) <= ?" : ''}
        ORDER BY COALESCE(to_date, substr(imported_at, 1, 10)) DESC, imported_at DESC, rowid DESC`,
    )
    .all(...([ctx.workspaceId, account.id, ...(asOf !== undefined ? [asOf] : [])] as string[])) as StatementRow[];
  if (statements.length === 0) return { ...shell, reason: 'no_statement' };
  const stmt = statements.find((s) => s.closing_balance_minor !== null);
  if (stmt === undefined) return { ...shell, reason: 'no_balance' };
  const statementDate = stmt.to_date ?? stmt.imported_at.slice(0, 10);
  if (stmt.balance_currency !== null && stmt.balance_currency !== account.currency) {
    return { ...shell, statementId: stmt.id, statementDate, reason: 'currency_differs' };
  }
  const open = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN t.credit_debit = 'CRDT' THEN t.amount_minor ELSE -t.amount_minor END), 0) AS s
         FROM bank_txn t ${LINE_STATE_JOINS('t')}
        WHERE t.workspace_id = ? AND t.bank_account_id = ? AND ${LINE_DATE('t')} <= ? AND ${LINE_STATE_EXPR('t')} = 'open'`,
    )
    .get(ctx.workspaceId, account.id, statementDate) as { n: number; s: number };
  const bank = stmt.closing_balance_minor as number;
  const ledger = ledgerBalanceInAccountCurrency(ctx, account, statementDate);
  return {
    ...shell,
    judgeable: true,
    statementId: stmt.id,
    statementDate,
    bankBalanceMinor: bank,
    ledgerBalanceMinor: ledger,
    openCount: open.n,
    openSumMinor: open.s,
    differenceMinor: bank - ledger - open.s,
    start: feedStart(ctx, account, statementDate),
  };
}

/** The day before an ISO date (calendar arithmetic in UTC, so no time zone can shift it). */
function dayBefore(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * The feed's start for ONE account, judged up to `asOf` (the statement the balance line reads): the
 * earliest statement with its own first day (FrToDt; an undated one would make "the day before" a
 * guess) and an opening balance in the account's currency, its first page first. A split statement's
 * opening balance is its first page's. Pure read, §H-TENANT.
 */
function feedStart(ctx: WorkspaceContext, account: AccountRow, asOf: string): BankAccountStart | null {
  const first = ctx.store.db
    .prepare(
      `SELECT from_date AS d, opening_balance_minor AS ob
         FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND opening_balance_minor IS NOT NULL
          AND from_date IS NOT NULL
          AND (balance_currency IS NULL OR balance_currency = ?)
          AND from_date <= ?
        ORDER BY from_date ASC, COALESCE(page_number, 1) ASC, imported_at ASC, rowid ASC
        LIMIT 1`,
    )
    .get(ctx.workspaceId, account.id, account.currency, asOf) as { d: string; ob: number } | undefined;
  if (first === undefined) return null;
  const ledger = ledgerBalanceInAccountCurrency(ctx, account, dayBefore(first.d));
  return { date: first.d, bankMinor: first.ob, ledgerMinor: ledger, gapMinor: first.ob - ledger };
}

function readAccount(ctx: WorkspaceContext, bankAccountId: string): AccountRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, name, iban, currency, ledger_account_id, opening_entry_id, archived FROM bank_account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, bankAccountId) as AccountRow | undefined;
}

// --- list_bank_inbox -----------------------------------------------------------------------------

export const BANK_INBOX_STATUS_FILTERS = [...BANK_LINE_STATES, 'all'] as const;
export const BANK_INBOX_DEFAULT_LIMIT = 50;
export const BANK_INBOX_MAX_LIMIT = 200;

/** D178 E3 (A39 §17.6): the money's direction a page may be narrowed to (Gutschriften, Belastungen). */
export const BANK_INBOX_DIRECTIONS = ['in', 'out'] as const;
export type BankInboxDirection = (typeof BANK_INBOX_DIRECTIONS)[number];

export interface ListBankInboxInput {
  bankAccountId?: string;
  /** ONE line by its id, in any state with `status: 'all'` (a deep link to a line beyond the first page). */
  bankTxnId?: string;
  status?: string;
  query?: string;
  from?: string;
  to?: string;
  /** D178 E3: `in` (money in, Gutschriften) or `out` (money out, Belastungen). */
  direction?: string;
  limit?: number;
  cursor?: string;
  /** D178 E3: skip this many lines of the filtered, ordered list (a numbered page); never with `cursor`. */
  offset?: number;
  savedViewId?: string;
  /**
   * D178 point 19: `duplicates` lists only the open lines that wait for a duplicate decision; its `total` is
   * the count the attention surfaces read (`list_bank_inbox { facet: 'duplicates' }`).
   */
  facet?: string;
}

/** D178 point 19: the facets `list_bank_inbox` narrows to (closed, §H-ENUM). */
export const BANK_INBOX_FACETS = ['duplicates', 'no_receipt'] as const;

export type ListBankInboxOk = {
  lines: BankInboxLine[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** Lines matching EVERY filter (the direction included) across every page. */
  total: number;
  /**
   * D178 E3 (A39 §17.6): the same filters WITHOUT the direction, counted per direction, so the two
   * Gutschriften / Belastungen chips show honest counts whichever of them is active. Always present on
   * the engine's answer; optional in the type only so a surface's own parsed copy may leave it out.
   */
  directionCounts?: { in: number; out: number };
  /** Per Bankkonto in scope: the balance line (spec L4). */
  summary: BankAccountBalance[];
  /**
   * A41.6/A41.7 (D184): `bank.bulk_learned_min` as answered by a person, or null while it is unanswered (an
   * ask-first setting: learned lines do not bulk, and the Studio asks the moment one is ticked). Optional in
   * the type only for a surface's own parsed copy.
   */
  bulkLearnedMin?: number | null;
};

function encodeCursor(date: string, rowid: number): string {
  return Buffer.from(JSON.stringify([date, rowid]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { date: string; rowid: number } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && Number.isSafeInteger(parsed[1])) {
      return { date: parsed[0], rowid: parsed[1] as number };
    }
  } catch {
    return null;
  }
  return null;
}

/** "89.90", "89,90" or "8990"-style text read as an amount in Rappen, for the amount half of `query`. */
function amountOfQuery(q: string): number | null {
  const m = /^\s*(\d{1,12})(?:[.,](\d{1,2}))?\s*$/.exec(q.replace(/'/g, ''));
  if (m === null) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

interface InboxRow extends BankTxnRow, BankTxnDetailRow {
  line_state: BankLineState;
  sort_date: string;
  rid: number;
}

/**
 * The inbox (spec §2): lines across ALL statements, newest first, one state each; an open line with its
 * proposal, a decided one with its decision. Default state filter `open`, the owner's "bank lines listed
 * separately, ready to book".
 */
export function listBankInbox(ctx: WorkspaceContext, input: ListBankInboxInput = {}): Result<ListBankInboxOk> {
  const guard =
    optionalId(input.bankAccountId, 'bankAccountId') ??
    optionalId(input.bankTxnId, 'bankTxnId') ??
    optionalText(input.status, 'status') ??
    optionalText(input.query, 'query') ??
    optionalDate(input.from, 'from') ??
    optionalDate(input.to, 'to') ??
    optionalId(input.cursor, 'cursor') ??
    optionalText(input.direction, 'direction') ??
    optionalId(input.savedViewId, 'savedViewId') ??
    optionalText(input.facet, 'facet');
  if (guard) return guard;
  if (input.facet !== undefined && !(BANK_INBOX_FACETS as readonly string[]).includes(input.facet)) {
    return err('invalid_input', { field: 'facet', allowed: [...BANK_INBOX_FACETS] });
  }
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1)) {
    return err('invalid_input', { field: 'limit', reason: 'a positive integer' });
  }
  if (input.offset !== undefined && (!Number.isSafeInteger(input.offset) || input.offset < 0)) {
    return err('invalid_input', { field: 'offset', reason: 'zero or a positive integer' });
  }
  if (input.offset !== undefined && input.cursor !== undefined) {
    return err('invalid_input', { field: 'offset', reason: 'page by cursor or by offset, not both' });
  }
  if (input.direction !== undefined && !(BANK_INBOX_DIRECTIONS as readonly string[]).includes(input.direction)) {
    return err('invalid_input', { field: 'direction', allowed: [...BANK_INBOX_DIRECTIONS] });
  }
  const viewed = applySavedView(ctx, 'bank_txn', input);
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;
  // `no_receipt` is about booked lines, so asked alone it reads those.
  const status = filter.status ?? (input.facet === 'no_receipt' ? 'booked' : 'open');
  if (!(BANK_INBOX_STATUS_FILTERS as readonly string[]).includes(status)) {
    return err('invalid_input', { field: 'status', allowed: [...BANK_INBOX_STATUS_FILTERS] });
  }
  const limit = Math.min(filter.limit ?? BANK_INBOX_DEFAULT_LIMIT, BANK_INBOX_MAX_LIMIT);
  let cursor: { date: string; rowid: number } | null = null;
  if (filter.cursor !== undefined) {
    cursor = decodeCursor(filter.cursor);
    if (cursor === null) return err('invalid_input', { field: 'cursor' });
  }
  if (filter.bankAccountId !== undefined && readAccount(ctx, filter.bankAccountId) === undefined) {
    return err('not_found', { bankAccountId: filter.bankAccountId });
  }

  const clauses = ['t.workspace_id = ?'];
  const params: (string | number)[] = [ctx.workspaceId];
  if (filter.bankAccountId !== undefined) {
    clauses.push('t.bank_account_id = ?');
    params.push(filter.bankAccountId);
  }
  // Critic M4 (lean): a deep link names one line that may sit beyond the loaded page.
  if (input.bankTxnId !== undefined) {
    clauses.push('t.id = ?');
    params.push(input.bankTxnId);
  }
  if (filter.from !== undefined) {
    clauses.push(`${LINE_DATE('t')} >= ?`);
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    clauses.push(`${LINE_DATE('t')} <= ?`);
    params.push(filter.to);
  }
  if (status !== 'all') {
    clauses.push(`${LINE_STATE_EXPR('t')} = ?`);
    params.push(status);
  }
  // D178 point 19: the lines waiting for the person's duplicate decision (open, flagged, not "Kein Duplikat").
  if (input.facet === 'duplicates') {
    clauses.push(`${LINE_STATE_EXPR('t')} = 'open' AND ${DUPLICATE_PENDING_SQL('t')}`);
  }
  // G22 §11.5: the booked lines «Ohne Beleg», by the rule every line's `needsReceipt` states.
  if (input.facet === 'no_receipt') clauses.push(NO_RECEIPT_SQL('t'));
  const q = typeof filter.query === 'string' ? filter.query.trim() : '';
  if (q.length > 0) {
    const like = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const amount = amountOfQuery(q);
    const fields = ['t.payer_name', 'd2.counterparty_name', 'd2.remittance_text', 't.reference_value', 't.entry_ref', 'd2.counterparty_iban'];
    const text = fields.map((f) => `lower(COALESCE(${f}, '')) LIKE ? ESCAPE '\\'`).join(' OR ');
    clauses.push(`(${text}${amount !== null ? ' OR t.amount_minor = ?' : ''})`);
    for (let i = 0; i < fields.length; i += 1) params.push(like);
    if (amount !== null) params.push(amount);
  }
  const from = `FROM bank_txn t ${LINE_STATE_JOINS('t')}
      LEFT JOIN bank_txn_detail d2 ON d2.workspace_id = t.workspace_id AND d2.bank_txn_id = t.id`;
  // D178 E3 (A39 §17.6): the two direction chips count every OTHER filter, so each shows what choosing
  // it would list; the direction itself then narrows `total` and the page.
  const byDirection = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN t.credit_debit = 'CRDT' THEN 1 ELSE 0 END), 0) AS i,
              COALESCE(SUM(CASE WHEN t.credit_debit = 'DBIT' THEN 1 ELSE 0 END), 0) AS o
         ${from} WHERE ${clauses.join(' AND ')}`,
    )
    .get(...params) as { i: number; o: number };
  const direction = typeof filter.direction === 'string' ? filter.direction : undefined;
  if (direction !== undefined) {
    if (!(BANK_INBOX_DIRECTIONS as readonly string[]).includes(direction)) {
      return err('invalid_input', { field: 'direction', allowed: [...BANK_INBOX_DIRECTIONS] });
    }
    clauses.push('t.credit_debit = ?');
    params.push(direction === 'in' ? 'CRDT' : 'DBIT');
  }
  const where = clauses.join(' AND ');
  const total = (ctx.store.db.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${where}`).get(...params) as { n: number }).n;
  const pageClauses = [...clauses];
  const pageParams = [...params];
  if (cursor !== null) {
    pageClauses.push(`(${LINE_DATE('t')} < ? OR (${LINE_DATE('t')} = ? AND t.rowid < ?))`);
    pageParams.push(cursor.date, cursor.date, cursor.rowid);
  }
  // One stable order for both ways of paging: the booking date, newest first, then the insertion order.
  const offset = typeof filter.offset === 'number' && filter.cursor === undefined ? filter.offset : 0;
  const rows = ctx.store.db
    .prepare(
      `SELECT t.*, ${LINE_STATE_EXPR('t')} AS line_state,
              ${LINE_DATE('t')} AS sort_date, t.rowid AS rid,
              d2.counterparty_name, d2.counterparty_iban, d2.remittance_text, d2.end_to_end_id
         ${from}
        WHERE ${pageClauses.join(' AND ')}
        ORDER BY sort_date DESC, t.rowid DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...pageParams, limit + 1, offset) as InboxRow[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > limit && last !== undefined ? encodeCursor(last.sort_date, last.rid) : null;

  const pc = page.some((r) => r.line_state === 'open') ? proposalContext(ctx) : null;
  const named = newestVorschlagByLine(ctx);
  const standards = pc !== null ? standardsOf(ctx, pc) : liveRulesIndex(ctx);
  const lineFilesOf = ctx.store.db.prepare(LINE_FILES_SQL);
  const statementCovers = ctx.store.db.prepare(
    `SELECT ${STATEMENT_COVERS_SQL('@entry', '@bank', '@ws')} AS covered`,
  );
  const decisions = new Map<string, BankInboxDecision>();
  for (const r of page) {
    if (r.line_state === 'open') continue;
    const link = readActiveLink(ctx, r.id);
    if (link === undefined) continue;
    decisions.set(r.id, {
      linkId: link.linkId,
      targetKind: link.targetKind,
      entryId: link.entryId,
      paymentId: link.paymentId,
      ignoreReason: link.ignoreReason,
      note: link.note,
      remainderMode: link.remainderMode,
      remainderMinor: link.remainderMinor,
      differenceMinor: link.differenceMinor,
      decidedBy: link.createdBy,
      decidedAt: link.createdAt,
      ruleId: link.ruleId,
      contactId: link.contactId,
      proposedRuleId: link.proposedRuleId,
      ruleChanged: link.ruleChanged,
    });
  }

  // The receipts of the entries the page's lines booked, by the one rule the Journal and the MWST check read too.
  const entryFiles = receiptFilesOf(ctx, [...decisions.values()].flatMap((d) => (d.entryId === null ? [] : [d.entryId])));
  // D178 (A39 §19): the page's facts in one read.
  const factsOf = readLineFactsMap(ctx, page.map((r) => r.id));
  const duplicateOf = readPossibleDuplicateMap(ctx, page.map((r) => r.id));
  // Under `transfer_only` TILL pairs no payout with a line, so an answer from before stands unread and is not shown.
  const saidNoPayout =
    page.some((r) => r.line_state === 'open' && r.credit_debit === 'CRDT') && payoutBookingModeOf(ctx) !== 'transfer_only' ? linesSaidNoPayout(ctx) : new Set<string>();
  const candidatesOf = readDuplicateCandidatesMap(ctx, page.map((r) => r.id));
  const duplicateDecisionOf = readDuplicateDecisionMap(ctx, page.map((r) => r.id));
  // A41.1: the receipt pool, read once for the page (null under belege.match_mode = off).
  // Security review: captured receipts only for a seat that may also read the filing register (the
  // `list_captures` right); otherwise `belegCandidates` is empty.
  const belege =
    page.some((r) => r.credit_debit === 'DBIT' && r.line_state !== 'ignored' && r.line_state !== 'matched') && holdsRead(ctx, BELEG_READ_CAPABILITY)
      ? belegMatchContext(ctx)
      : null;
  // A41.8 (D193): the page's receipt reader; under `belege.vat_from_receipt` = `propose` the proposals take its code.
  const rc = receiptVatContext(ctx, belege, (id) => factsOf.get(id) ?? null);
  if (pc !== null) attachReceiptVat(pc, rc);
  const baseCurrency = baseCurrencyOf(ctx);
  let ec: EvidenceContext | null = null;
  let tolerance: number | null = null;
  const vatTolerance = (): number => (tolerance ??= getSetting<number>(ctx, 'belege.vat_delta_tolerance_rappen'));
  const draftedOf = ctx.store.db.prepare('SELECT action_tool, payload_json FROM agent_action WHERE workspace_id = ? AND id = ?');
  // A41.6: the bulk threshold, null while the ask-first setting is unanswered.
  const bulkLearnedMin = answeredSetting<number>(ctx, 'bank.bulk_learned_min');
  const lines: BankInboxLine[] = page.map((r) => {
    const decision = decisions.get(r.id);
    const detail: BankTxnDetailRow = {
      counterparty_name: r.counterparty_name,
      counterparty_iban: r.counterparty_iban,
      remittance_text: r.remittance_text,
      end_to_end_id: r.end_to_end_id,
    };
    const proposal = r.line_state === 'open' && pc !== null ? proposeForLine(ctx, pc, r, detail) : null;
    const entryId = decision?.entryId ?? null;
    const lineFiles = (lineFilesOf.all(ctx.workspaceId, r.id) as { id: string }[]).map((f) => f.id);
    const receiptCount = new Set([...lineFiles, ...((entryId !== null ? entryFiles.get(entryId) : undefined) ?? [])]).size;
    const needsReceipt =
      r.line_state === 'booked' &&
      decision?.targetKind === 'accounts' &&
      receiptCount === 0 &&
      (statementCovers.get({ entry: entryId, bank: r.bank_account_id, ws: ctx.workspaceId }) as { covered: number }).covered !== 1;
    const found =
      belege !== null && (r.line_state === 'open' || needsReceipt) ? rc.candidatesFor(r, detail) : [];
    // A41.4: each group's printed VAT beside what the booking computes (open: the proposal's target; booked:
    // the entry's stored trace), only when a receipt states one.
    const belegCandidates = !found.some((g) => g.files.some((f) => f.vatAmountMinor !== null))
      ? found
      : withVatComparisons(found, r.line_state === 'open' ? computedVatOf(ctx, r, proposal?.target ?? null) : bookedVatOf(ctx, entryId), vatTolerance());
    // A41.8: the line's receipt beside the booking, through the same comparison.
    const readings = rc.readingsFor(r, detail, { state: r.line_state === 'open' ? 'open' : r.line_state === 'booked' ? 'booked' : 'other', entryId, needsReceipt });
    const vat =
      readings.length === 0
        ? { vatCheck: 'none' as const, comparison: null }
        : receiptVatCheck(
            readings,
            r,
            baseCurrency,
            r.line_state === 'open'
              ? {
                  booksAccounts: bookedLegsOf(ctx, r, proposal?.target ?? null) !== null,
                  vatMinor: computedVatOf(ctx, r, proposal?.target ?? null),
                  selfAssessed: targetSelfAssessed(ctx, r, proposal?.target ?? null),
                }
              : { booksAccounts: decision?.targetKind === 'accounts', vatMinor: bookedVatOf(ctx, entryId), selfAssessed: entrySelfAssessed(ctx, entryId) },
            vatTolerance(),
          );
    // A41.2: the engine's evidence for the line's pending booking Vorschlag.
    const actionId = named.get(r.id);
    let vorschlagEvidence: VorschlagEvidence | null = null;
    // Paper critic v3 #2: the pick bar approves a line's Vorschlag through `approve_drafted_actions`, whose reach is
    // the STORED verb (`BANK_BATCHABLE_VERBS`); a Vorschlag outside it (a drafted `create_entry_for_txn`) is never bulk-bookable.
    let vorschlagBatchable = true;
    if (r.line_state === 'open' && pc !== null && actionId !== undefined) {
      const drafted = draftedOf.get(ctx.workspaceId, actionId) as { action_tool: string; payload_json: string } | undefined;
      if (drafted !== undefined && !BANK_BATCHABLE_VERBS.includes(drafted.action_tool)) vorschlagBatchable = false;
      if (drafted !== undefined && (drafted.action_tool === 'book_bank_line' || BANK_LINE_WRAPPERS.includes(drafted.action_tool))) {
        let payload: Record<string, unknown> = {};
        try {
          payload = JSON.parse(drafted.payload_json) as Record<string, unknown>;
        } catch {
          payload = {};
        }
        // A wrapper's Vorschlag is judged as the bank-line decision it stands for (read only, `bankLineViewOf`).
        if (drafted.action_tool !== 'book_bank_line') payload = bankLineViewOf(ctx, drafted.action_tool, payload) ?? {};
        ec ??= evidenceContext(ctx, pc, belege);
        const target = payload['target'];
        vorschlagEvidence = evidenceForBooking(ctx, ec, r, detail, factsOf.get(r.id) ?? null, target !== null && typeof target === 'object' ? (target as BankProposalTarget) : null, payload['attach']);
      }
    }
    return {
      bankTxnId: r.id,
      bankAccountId: r.bank_account_id,
      statementId: r.statement_id,
      state: r.line_state,
      bookingDate: r.booking_date,
      valueDate: r.value_date,
      amountMinor: signedAmountOf(r),
      currency: r.currency,
      creditDebit: r.credit_debit,
      reversal: r.reversal_ind === 1,
      counterparty: { name: r.counterparty_name ?? r.payer_name, iban: r.counterparty_iban },
      derivedCounterparty: lineCounterpartyOf(ctx, r, detail)?.derived ?? null,
      remittance: {
        text: r.remittance_text,
        referenceKind: r.reference_kind,
        referenceValue: r.reference_value,
        endToEndId: r.end_to_end_id,
      },
      entryRef: r.entry_ref,
      creditId: r.credit_id,
      decision: decision ?? null,
      proposal,
      attention: r.line_state === 'open' ? attentionOf(proposal, Math.abs(r.amount_minor), named.has(r.id)) : null,
      receiptCount,
      needsReceipt,
      belegCandidates,
      vorschlagEvidence,
      bulkBookable:
        r.line_state === 'open' &&
        vorschlagBatchable &&
        isBulkBookable(proposal, Math.abs(r.amount_minor), actionId === undefined ? null : { evidence: vorschlagEvidence }, bulkLearnedMin),
      belegAssignment: belegAssignmentView(ctx, r.id),
      vatCheck: vat.vatCheck,
      receiptVat: receiptVatViewOf(readings, vat.comparison),
      ...(() => {
        const mark = r.line_state === 'open' ? newVersionToAssignView(ctx, r.id) : null;
        return { newVersionToAssign: mark, newVersionOrigin: newVersionOriginOf(ctx, mark) };
      })(),
      ...(() => {
        const key = standardKeyOfLine(ctx, r, detail);
        const rules = key === null ? [] : (standards.get(key) ?? []);
        const used = proposal !== null && (proposal.reasonCode === 'standard' || proposal.reasonCode === 'rule_needs_amount' || proposal.reasonCode === 'rule_computed' || proposal.reasonCode === 'rule_ignore') ? proposal.reasonParams['standardId'] : undefined;
        return { standardId: typeof used === 'string' ? used : (rules[0]?.id ?? null), ruleIds: rules.map((rule) => rule.id) };
      })(),
      vorschlagActionId: named.get(r.id) ?? null,
      followUp: (() => {
        // D176: the rule that decided the line (live or since edited: the decision names the row it used).
        const ruleId = decision?.ruleId ?? null;
        if (ruleId === null) return null;
        const rule = readRuleRow(ctx, ruleId);
        return rule === undefined ? null : resolveFollowUp(ctx, rule.follow_up_standard_id);
      })(),
      facts: factsOf.get(r.id) ?? null,
      possibleDuplicateOf: duplicateOf.get(r.id) ?? null,
      possibleDuplicates: candidatesOf.get(r.id) ?? [],
      payoutAnswer: r.line_state === 'open' && saidNoPayout.has(r.id) ? 'none' : null,
      needsDuplicateDecision: r.line_state === 'open' && duplicateOf.has(r.id) && duplicateDecisionOf.get(r.id)?.decision !== 'distinct',
      duplicateDecision: duplicateDecisionOf.get(r.id) ?? null,
    };
  });

  const accounts =
    filter.bankAccountId !== undefined
      ? [readAccount(ctx, filter.bankAccountId) as AccountRow]
      : (ctx.store.db
          .prepare('SELECT id, name, iban, currency, ledger_account_id, opening_entry_id, archived FROM bank_account WHERE workspace_id = ? AND archived = 0 ORDER BY name, rowid')
          .all(ctx.workspaceId) as AccountRow[]);
  const summary = accounts.map((a) => accountBalance(ctx, a, filter.to));
  return ok<ListBankInboxOk>({ lines, nextCursor, total, directionCounts: { in: byDirection.i, out: byDirection.o }, summary, bulkLearnedMin });
}

// --- G22 `bank_reconciled` (spec §4.5, D139) ----------------------------------------------------------

export type BankReconciledAccount = {
  bankAccountId: string;
  name: string;
  /**
   * `not_started` (D139): the account has no camt.053, or the period ends before its FIRST statement
   * opens; it passes, whatever the ledger holds earlier. `not_covered`: no statement reaches the period
   * end and no later one opens where the last closed (fails, `action: 'import_camt'`). `open_lines`: a
   * line booked in the period, or a hand-typed A21 credit of it, is still open (fails). `difference`:
   * the bank balance at the period end differs from the ledger balance that day (fails). `reconciled`.
   */
  status: 'reconciled' | 'difference' | 'open_lines' | 'not_covered' | 'not_started';
  statementId: string | null;
  /** The closing date of the statement the judgment rests on. */
  statementDate: string | null;
  /** The date the bank and the books were compared at: the period end when judged, else null. */
  judgedAt: string | null;
  /** The action that clears a failing row (`import_camt` when a statement is missing), else null. */
  action: 'import_camt' | null;
  /** Open lines booked in the period plus open hand-typed credits of the period. */
  openLines: number;
  bankBalanceMinor: number | null;
  ledgerBalanceMinor: number | null;
  differenceMinor: number | null;
  reason: string | null;
};

export type BankReconciledResult = {
  passed: boolean;
  /**
   * The open bank lines of the period, the number `openBankLinesIn` gives and the Bank page lists. What else
   * keeps the period open (an account without a statement for its end, a difference, an open hand-typed
   * credit) stands in `accounts` and `openCredits`; it is no bank line and is never added to this figure.
   */
  count: number;
  accounts: BankReconciledAccount[];
  /** The same figure as `count`. */
  openLines: number;
  openCredits: number;
};

/**
 * Bank lines dated inside the period with no decision yet, on accounts in use (the inbox's own state rule).
 * THE count of open bank lines: the MWST page's Prüfpunkt, the calendar row and G22's `bank_reconciled` all
 * read it, so one quarter never shows two numbers.
 */
export function openBankLinesIn(ctx: WorkspaceContext, periodStart: string, periodEnd: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM bank_txn t ${LINE_STATE_JOINS('t')}
         JOIN bank_account a ON a.id = t.bank_account_id AND a.workspace_id = t.workspace_id AND a.archived = 0
        WHERE t.workspace_id = ? AND ${LINE_DATE('t')} >= ? AND ${LINE_DATE('t')} <= ? AND ${LINE_STATE_EXPR('t')} = 'open'`,
    )
    .get(ctx.workspaceId, periodStart, periodEnd) as { n: number };
  return row.n;
}

interface CoverageStatement {
  id: string;
  statement_id: string;
  electronic_seq_nb: string | null;
  from_date: string | null;
  to_date: string;
  opening_balance_minor: number | null;
  closing_balance_minor: number | null;
  balance_currency: string | null;
}

/**
 * Where statement coverage begins (D139): the FIRST camt.053's opening day, else null (no statement at
 * all). Nothing else: postings before it are books a statement never vouched for, and do not fail.
 */
function accountStartOf(ctx: WorkspaceContext, account: AccountRow): string | null {
  const first = ctx.store.db
    .prepare(
      `SELECT MIN(COALESCE(from_date, to_date)) AS d FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND message_type = 'camt053' AND COALESCE(from_date, to_date) IS NOT NULL`,
    )
    .get(ctx.workspaceId, account.id) as { d: string | null };
  return first.d;
}

/**
 * The bank balance at the END of `day` (critic A39-10), from the statements: a statement COVERING the
 * day gives its closing balance less the lines it books after the day (a camt.053 closing balance is a
 * booked balance, so the booking date decides); a day in a gap between two statements is judged when the
 * next statement opens exactly where the previous one closed (nothing was booked in the gap). Otherwise
 * the coverage ends before the day (`gap`) or there is no statement at all (`none`).
 */
function bankBalanceAt(
  ctx: WorkspaceContext,
  account: AccountRow,
  day: string,
): { kind: 'covered'; statement: CoverageStatement; balanceMinor: number } | { kind: 'gap'; statement: CoverageStatement } | { kind: 'none' } {
  const cols = 'id, statement_id, electronic_seq_nb, from_date, to_date, opening_balance_minor, closing_balance_minor, balance_currency';
  const covering = ctx.store.db
    .prepare(
      `SELECT ${cols} FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND last_page_ind = 1 AND closing_balance_minor IS NOT NULL
          AND to_date IS NOT NULL AND to_date >= ? AND COALESCE(from_date, to_date) <= ?
        ORDER BY to_date ASC, imported_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, account.id, day, day) as CoverageStatement | undefined;
  if (covering !== undefined) {
    const later = ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN t.credit_debit = 'CRDT' THEN t.amount_minor ELSE -t.amount_minor END), 0) AS s
           FROM bank_txn t
          WHERE t.workspace_id = ? AND t.bank_account_id = ? AND ${LINE_DATE('t')} > ?
            AND t.statement_id IN (SELECT p.id FROM bank_statement p
                                    WHERE p.workspace_id = ? AND p.bank_account_id = ? AND p.statement_id = ?
                                      AND COALESCE(p.electronic_seq_nb, '') = COALESCE(?, ''))`,
      )
      .get(ctx.workspaceId, account.id, day, ctx.workspaceId, account.id, covering.statement_id, covering.electronic_seq_nb) as { s: number };
    return { kind: 'covered', statement: covering, balanceMinor: (covering.closing_balance_minor as number) - later.s };
  }
  const prev = ctx.store.db
    .prepare(
      `SELECT ${cols} FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND last_page_ind = 1 AND closing_balance_minor IS NOT NULL
          AND to_date IS NOT NULL AND to_date < ?
        ORDER BY to_date DESC, imported_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, account.id, day) as CoverageStatement | undefined;
  if (prev === undefined) return { kind: 'none' };
  const next = ctx.store.db
    .prepare(
      `SELECT ${cols} FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND opening_balance_minor IS NOT NULL
          AND COALESCE(from_date, to_date) > ?
        ORDER BY COALESCE(from_date, to_date) ASC, imported_at DESC, rowid ASC LIMIT 1`,
    )
    .get(ctx.workspaceId, account.id, day) as CoverageStatement | undefined;
  if (next !== undefined && next.opening_balance_minor === prev.closing_balance_minor) {
    return { kind: 'covered', statement: prev, balanceMinor: prev.closing_balance_minor as number };
  }
  return { kind: 'gap', statement: prev };
}

/**
 * "Bank abgestimmt" for a period (spec §4.5, D139). Every non-archived Bankkonto is judged at the period
 * END: `not_started` before its first camt.053 (or with none), else its bank balance at that day, from a
 * statement covering it (or a gap the next statement proves empty), must equal the linked account's
 * ledger balance that day, and no line booked inside the period, nor a hand-typed A21 credit of it, may
 * still be open. Lines are counted by their OWN booking date only, so an old line stranded in a filed
 * quarter never fails every later period again (walk B17.3).
 */
export function bankReconciledForPeriod(ctx: WorkspaceContext, periodStart: string, periodEnd: string): BankReconciledResult {
  const accounts = ctx.store.db
    .prepare('SELECT id, name, iban, currency, ledger_account_id, opening_entry_id, archived FROM bank_account WHERE workspace_id = ? AND archived = 0 ORDER BY name, rowid')
    .all(ctx.workspaceId) as AccountRow[];
  const openLinesOf = ctx.store.db.prepare(
    `SELECT COUNT(*) AS n FROM bank_txn t ${LINE_STATE_JOINS('t')}
      WHERE t.workspace_id = ? AND t.bank_account_id = ?
        AND ${LINE_DATE('t')} >= ? AND ${LINE_DATE('t')} <= ? AND ${LINE_STATE_EXPR('t')} = 'open'`,
  );
  // A hand-typed A21 credit: no bank line carries it (spec L2: a camt credit is known by `bank_txn.credit_id`
  // or a non-null `reconciliation_match.bank_txn_id`).
  const openCreditsOf = ctx.store.db.prepare(
    `SELECT COUNT(*) AS n FROM reconciliation_match m
      WHERE m.workspace_id = ? AND m.bank_account_id = ? AND m.status = 'open' AND m.bank_txn_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM bank_txn t WHERE t.workspace_id = m.workspace_id AND t.credit_id = m.id)
        AND m.value_date >= ? AND m.value_date <= ?`,
  );
  const result: BankReconciledAccount[] = [];
  let openCredits = 0;
  for (const a of accounts) {
    const base: BankReconciledAccount = {
      bankAccountId: a.id,
      name: a.name,
      status: 'not_started',
      statementId: null,
      statementDate: null,
      judgedAt: null,
      action: null,
      openLines: 0,
      bankBalanceMinor: null,
      ledgerBalanceMinor: null,
      differenceMinor: null,
      reason: null,
    };
    const start = accountStartOf(ctx, a);
    if (start === null || periodEnd < start) {
      result.push({ ...base, reason: start === null ? 'no_statement' : 'period_before_first_statement' });
      continue;
    }
    // Counted before the balance is judged: an account no statement covers has open lines too, and leaving
    // them out made the same quarter read 24 here and 28 on the MWST page.
    const lines = (openLinesOf.get(ctx.workspaceId, a.id, periodStart, periodEnd) as { n: number }).n;
    const credits = (openCreditsOf.get(ctx.workspaceId, a.id, periodStart, periodEnd) as { n: number }).n;
    openCredits += credits;
    const covered = bankBalanceAt(ctx, a, periodEnd);
    if (covered.kind !== 'covered') {
      result.push({
        ...base,
        openLines: lines + credits,
        status: 'not_covered',
        statementId: covered.kind === 'gap' ? covered.statement.id : null,
        statementDate: covered.kind === 'gap' ? covered.statement.to_date : null,
        reason: 'statement_missing_for_period_end',
        action: 'import_camt',
      });
      continue;
    }
    const stmt = covered.statement;
    const ledger = ledgerBalanceInAccountCurrency(ctx, a, periodEnd);
    const currencyDiffers = stmt.balance_currency !== null && stmt.balance_currency !== a.currency;
    const difference = currencyDiffers ? null : covered.balanceMinor - ledger;
    const judged = {
      ...base,
      statementId: stmt.id,
      statementDate: stmt.to_date,
      judgedAt: periodEnd,
      openLines: lines + credits,
      bankBalanceMinor: covered.balanceMinor,
      ledgerBalanceMinor: ledger,
      differenceMinor: difference,
    };
    if (lines + credits > 0) result.push({ ...judged, status: 'open_lines' });
    else if (difference !== 0) result.push({ ...judged, status: 'difference', ...(currencyDiffers ? { reason: 'currency_differs' } : {}) });
    else result.push({ ...judged, status: 'reconciled' });
  }
  const openLines = openBankLinesIn(ctx, periodStart, periodEnd);
  return {
    passed: result.every((r) => r.status === 'reconciled' || r.status === 'not_started'),
    count: openLines,
    accounts: result,
    openLines,
    openCredits,
  };
}
