/**
 * A25's eleven verbs, defined here and spread into `ACTIONS` as one line (the `fxActions`
 * precedent), so several agents appending to the append-only registry at once collide over a line
 * rather than a block.
 *
 * THE NAMING RULE THE TWO EXPORT SURFACES SHARE, stated because the near-collision is real: A08
 * already owns `export_statement` (SINGULAR, one statement per call, any of the four kinds).
 * `export_statements` (PLURAL) is deliberately not a near-twin of it: it is the Treuhänder's filing
 * PAIR, Bilanz plus Erfolgsrechnung in one call, and its engine verb DELEGATES to A08's own
 * `exportStatement` per statement, so the two tools can never disagree about a figure. The
 * descriptions below say so, because an agent choosing between the two tools has only these
 * sentences to choose with.
 *
 * SIX WRITES, FIVE READS. The writes are review METADATA (an `entry_review` event row each,
 * §H-AUDIT: posted entries are never mutated, correction stays A02's reversal); the reads are the
 * coverage model, the page's list with its checks (§11) and the three filing exports (P5, artifacts idempotent to the byte). Locking a
 * reviewed period is A03's own `lock_period`: A25 deliberately mints no second lock verb.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  commentEntry,
  withdrawNote,
  flagEntry,
  unflagEntry,
  approveEntry,
  approveEntries,
  reviewStatus,
  reviewChecks,
  preparePeriod,
  exportJournal,
  exportStatements,
  exportVat,
} from '../core/review/index.js';
import type { ActionKind } from './actionKind.js';

export interface ReviewActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  BOOL: { readonly type: 'boolean' };
}

export function reviewActions(h: ReviewActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR, BOOL } = h;

  return [
    ctxAction(
      'comment_entry',
      'write:correctable:internal',
      'Ask or note something about a posted journal entry without touching it: appends one comment to the entry review thread (Prüfvermerk) and never changes the entry itself or its review status. The Treuhänder queries, the client answers with a correcting reversal (reverse_entry), never an edit.',
      ctxSchema({ entryId: STR, text: STR, idempotencyKey: STR }, ['entryId', 'text', 'idempotencyKey']),
      (ctx, input) => commentEntry(ctx, input as never),
    ),
    ctxAction(
      'withdraw_note',
      'write:correctable:internal',
      "Take back a note you wrote on a posted entry (comment_entry, or the words given with a mark or an approval), or put it back with withdrawn: false. reviewId is the note's id from get_entry. The note stays on record in withdrawnNotes; the entry, its review status and the mark do not change. Only the author can (not_own_note otherwise). A note already in the asked state answers changed: false.",
      ctxSchema({ reviewId: STR, withdrawn: BOOL, idempotencyKey: STR }, ['reviewId', 'idempotencyKey']),
      (ctx, input) => withdrawNote(ctx, input as never),
    ),
    ctxAction(
      'flag_entry',
      'write:correctable:internal',
      'Flag a posted journal entry as questioned (beanstandet); reason is optional (D204), the event keeps who and when: review metadata only, the posted rows stay untouched. The entry shows as flagged in review_status until someone approves it; the books are corrected by reversal, never by edit.',
      ctxSchema({ entryId: STR, reason: STR, idempotencyKey: STR }, ['entryId', 'idempotencyKey']),
      (ctx, input) => flagEntry(ctx, input as never),
    ),
    ctxAction(
      'approve_entry',
      'write:correctable:statutory',
      'Sign off one checked entry (freigeben): sets its review status to approved, as metadata, neither locking nor altering the entry. Approving an already-reversed entry is allowed and reported with alreadyReversed. A sign-off is a human act: requires the review capability (Treuhänder/owner) and no automation rule may fire it.',
      ctxSchema({ entryId: STR, note: STR, idempotencyKey: STR }, ['entryId', 'idempotencyKey']),
      (ctx, input) => approveEntry(ctx, input as never),
    ),
    ctxAction(
      'approve_entries',
      'write:correctable:statutory',
      "Sign off several checked entries in one act (freigeben), each named by its id with the seen token review_checks answered for it (at most 500). Every entry is read again first: one that still is what was seen is approved, exactly as approve_entry does it; one that was marked, commented, reversed or got another reason since is left alone and answered in skipped with reason changed (already_approved for one that was signed off meanwhile). Entries not named are never touched, so nothing that arrived since is swept along. An unknown id refuses the whole call. Same rights and limits as approve_entry: a sign-off is a human act.",
      ctxSchema(
        {
          entries: {
            type: 'array',
            minItems: 1,
            maxItems: 500,
            items: { type: 'object', additionalProperties: false, required: ['entryId', 'seen'], properties: { entryId: STR, seen: STR } },
          },
          idempotencyKey: STR,
        },
        ['entries', 'idempotencyKey'],
      ),
      (ctx, input) => approveEntries(ctx, input as never),
    ),
    ctxAction(
      'unflag_entry',
      'write:correctable:statutory',
      'Take the mark off a flagged entry without approving it: it is open again and the mark stays in its history. note is optional. On an entry that is not flagged it writes nothing and answers changed: false, so it never undoes an approval. It settles a question somebody asked, so it needs the review capability and no automation rule may fire it.',
      ctxSchema({ entryId: STR, note: STR, idempotencyKey: STR }, ['entryId', 'idempotencyKey']),
      (ctx, input) => unflagEntry(ctx, input as never),
    ),
    ctxAction(
      'review_checks',
      'read',
      "What to look at before signing a period off ('YYYY-MM', or 'YYYY': the business year that starts in it): every posted entry with its number, leading debit and credit account, VAT codes and rates, total in the book's currency, receipt (count, needed, fileIds: on the entry or the record it was booked from: bill, invoice, bank line, payment, claim, asset), supplier, review status, last note and the reasons it stands out. The six reasons, each with its facts: receipt (needs one, has none), account and tax (this supplier was booked at least three times before, never this way: usualAccount or usualTaxCode, times), foreign_supplier (software, hosting or advertising of a supplier abroad without a Swiss MWST number, booked without Bezugsteuer in a registered company: country), round (a multiple of roundFromMinor booked by hand, by the agent or from the bank), duplicate (an earlier entry within seven days, same supplier, currency and amount: twin). A reason points, it never blocks or changes anything, and an entry without one is not thereby correct. codeQuestion: what the entry still lacks a MWST code for (income, payee as the bank printed it, null without the bank's read right, costs with accountId, number, name, always), null when nothing is asked: correct it, or answer a cost with vat_no_code_state (always: scope supplier is possible). answered: the standing answers that hold for the period's entries, to take back by statementId. checks says which are on (settings review.check_*). seen is the token approve_entries wants back. An agent gets no description for a settlement booking or its storno: the entry then says descriptionHidden: true (settings key settlement.agent_sees_email = shown lifts it). savedViewId applies a saved review view (G00).",
      ctxSchema({ period: STR, savedViewId: STR }, []),
      (ctx, input) => reviewChecks(ctx, input as never),
    ),
    ctxAction(
      'review_status',
      'read',
      "Review coverage for a period ('YYYY-MM', or 'YYYY': the business year that starts in it): approved/flagged/open counts plus every posted entry with its current review state, last reviewer and comment/flag counts. This is the bar behind the review surface, and what says whether a period is ready for lock_period (A03) and export. savedViewId applies a saved review view (G00): its stored period is used when none is named here; an explicit period always wins.",
      ctxSchema({ period: STR, savedViewId: STR }, []),
      (ctx, input) => reviewStatus(ctx, input as never),
    ),
    ctxAction(
      'prepare_period',
      'write:correctable:internal',
      "Ready a period for the Treuhänder's review: builds one packet (review coverage, draft count, unmatched bank items from the camt and QR queues, open debtors, MWST preview, whose own periodStart and periodEnd name its days: of a year it is the calendar year, the tax period) and leaves machine flags on anomalies it detects (a duplicate-looking posting, a line missing a tax code where the account declares a default). An entry a person approved stays approved: the finding is written beside it as a remark and its flag answers `approved: true`. It never approves, locks, or exports: those stay human acts. Idempotent per period, a re-run refreshes the packet and never duplicates a flag.",
      ctxSchema({ period: STR, idempotencyKey: STR }, ['period', 'idempotencyKey']),
      (ctx, input) => preparePeriod(ctx, input as never),
    ),
    ctxAction(
      'export_journal',
      'read',
      "The Buchungsjournal as a locale-neutral CSV file, base64-encoded: one row per posted line exactly as the ledger holds it (integer Rappen in line and base currency, ISO dates, stored fx_rate and VAT trace values verbatim, OR Art. 958f: a faithful copy, never a recomputation), plus a footing total record. Give EITHER period ('YYYY-MM', or 'YYYY': the business year that starts in it) OR from and to (ISO dates, both inclusive); both, neither, one bound alone or from after to are refused (period_and_range_conflict, period_or_range_required, range_incomplete, range_inverted). Optional filters: account (an account id or number; keeps every whole entry with a line on it, so the file still balances; unknown_account otherwise), source (a journal source such as invoice), status (posted only: drafts are never exported). number and savedViewId are refused (unsupported_filter). A range that is not a whole month or year, or any filter, writes a scope record naming the dates and filters into the file, labels the total as the total of the lines in this file, and a filtered file is named journal-auszug-...; a whole month as from/to is the period's own file. Same input, same bytes. Nothing is transmitted anywhere.",
      ctxSchema({ period: STR, from: STR, to: STR, account: STR, source: STR, status: STR, format: STR }, []),
      (ctx, input) => exportJournal(ctx, input as never),
    ),
    ctxAction(
      'export_statements',
      'read',
      "The filing pair: the Bilanz as of the last day AND the Erfolgsrechnung over the dates, one artifact each, format 'pdf' or 'csv'. Give EITHER period ('YYYY-MM', or 'YYYY': the business year that starts in it) OR from and to (ISO dates, inclusive; the Bilanz is as of to); the same refusals as export_journal. No filters: a filtered Bilanz is not a Bilanz (unsupported_filter). A range that does not run from a month's first to a month's last day answers notice range_not_whole_months (month-end Abgrenzungen may be missing). Each statement is rendered by A08's own export_statement engine (this tool only packages the pair), so the figures cannot differ from the screen or from export_statement, and A08's statutory caveats apply unchanged: do not present the Bilanz as the OR minimum structure.",
      ctxSchema({ period: STR, from: STR, to: STR, format: STR }, []),
      (ctx, input) => exportStatements(ctx, input as never),
    ),
    ctxAction(
      'export_vat',
      'read',
      "The MWST-Abrechnung figures of a period as a per-form-line CSV working paper: every Ziffer line exactly as vat_return computes it (stored trace values, never recomputed), plus the payable (Ziffer 500) and credit (Ziffer 510) totals. period is YYYY-MM, YYYY, YYYY-Qn or YYYY-Hn, from 1995 (the MWST era). No from/to: MWST periods are fixed (unsupported_range). A label names the file (mwst-2026-Q3.csv); a label that is not a filing period of the book's method that year (vat_periods lists those: quarters under effektiv, half-years under Saldo) still exports, with notice not_a_filing_period, filingPeriods and filingMethod (the method governing the label, as artifact.method); a label touching a switch-year stub answers notice switch_year_stub_not_modelled. The file a Treuhänder lays beside the annual accounts; the ESTV ePortal upload artifact itself is vat_export_ech0217, not this.",
      ctxSchema({ period: STR, format: STR }, ['period']),
      (ctx, input) => exportVat(ctx, input as never),
    ),
  ];
}
