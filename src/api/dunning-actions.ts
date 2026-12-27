/**
 * A15, the Mahnwesen verb surface: propose, issue, send, and the reads around them.
 *
 * Eleven tools, seven writes. The vocabulary is the product's own (the A14/A16 rule): the surface is
 * the **Mahnwesen**, a batch is a **Mahnlauf**, the fee is the **Mahngebühr**, the interest note is
 * the **Verzugszins**. A tool description is the only thing an agent has to pick a verb with.
 *
 * THE AGENT STORY IS THE SPLIT (US-A15.5): `propose_dunning_run` persists a reviewable draft and
 * nothing else, so an agent (or a G01 rule) may call it freely; `issue_dunning_run` and
 * `send_dunning_run` are the commitment and the outbound act, each P8-gated inside the engine
 * (`confirmed: true` or the workspace dial), so the human approves what actually reaches a
 * customer. There is deliberately no un-issue: a mistaken or waived fee is reversed by
 * `dunning_fee_reverse` (D169, §H-AUDIT; the raw `reverse_entry` refuses the fee entry `owned_by`). A mistaken PROPOSAL is discarded with `discard_dunning_run` (D161.3), which frees the
 * day's run slot; nothing was booked or sent, and the discard stays on the audit trail.
 *
 * Defined here rather than inline in `registry.ts` for the reason §H-FX established: the registry
 * is one append-only tool list several capability branches append to at once, so the smaller the
 * hunk, the cheaper the merge. The helpers arrive as a parameter to keep the module graph acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  getDunningConfig,
  setDunningConfig,
  proposeDunningRun,
  discardDunningRun,
  issueDunningRun,
  reverseDunningFee,
  sendDunningRun,
  renderDunningPdf,
  listDunningRuns,
  getDunningRun,
  markDunningLetterPosted,
  DUNNING_REFREEZE_MODES,
  DUNNING_LETTER_DATES,
  DUNNING_NET_CREDITS,
  validateRefreezeOverride,
} from '../core/dunning/index.js';
import type { ActionKind } from './actionKind.js';

export interface DunningActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
  /** D174: the per-call override of the re-freeze settings is refused before a Vorschlag is drafted. */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
}

export function dunningActions(h: DunningActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL } = h;

  const LEVELS = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        level: INT,
        daysOverdue: INT,
        minIntervalDays: INT,
        deadlineDays: INT,
        feeMinor: INT,
        bookFee: BOOL,
        feeIncomeAccountId: STR,
        showInterest: BOOL,
        interestBp: INT,
        templateKey: STR,
        taxCode: { type: ['string', 'null'], description: 'Not accepted here: the VAT of a Mahngebühr follows the chased invoice (D69).' },
      },
      required: ['level', 'daysOverdue'],
    },
  } as const;

  return [
    ctxAction(
      'get_dunning_config',
      'read',
      `The Mahnwesen policy: the three escalation levels with their days-overdue thresholds, the Mahngebühr per level (amount and fee-income account; a positive fee always books, and its VAT follows the chased invoice's own rates automatically per D69), the Verzugszins note settings (Art. 104 OR: 5% p.a. is the statutory default, only a HIGHER contractual rate is configurable), and whether this workspace chose the policy or is on the shipped defaults (1./2./3. Mahnung at 10/20/30 days overdue, no fee, no interest note). Reads only.`,
      ctxSchema(),
      (ctx) => getDunningConfig(ctx),
    ),
    ctxAction(
      'set_dunning_config',
      'write:reversible:internal',
      `Set the Mahnwesen policy: all three levels in one write, thresholds strictly increasing. A Mahngebühr has NO statutory basis and is chargeable only when contractually agreed, so it defaults to zero; a positive fee always BOOKS (the letter demands exactly what books) and needs an income account. There is no tax code to configure: the fee's VAT splits pro rata across the chased invoice's own rate bases at issue (D69, ESTV practice: the fee is part of the underlying supply's Entgelt). minIntervalDays per level is the minimum days that must pass after the previous level's letter issued before this level is reached (default 10), so an invoice already past every threshold escalates one letter per interval rather than 1./2./3. in three days; 0 disables the spacing for that level. The Verzugszins rate floor is 500 bp (Art. 104 OR) and the note is computed on the invoice principal, actual days over 365. A repeat call under the same idempotencyKey writes nothing.`,
      ctxSchema({ levels: LEVELS, idempotencyKey: STR }, ['levels', 'idempotencyKey']),
      (ctx, input) => setDunningConfig(ctx, input as never),
    ),
    ctxAction(
      'propose_dunning_run',
      'write:correctable:internal',
      `Propose a Mahnlauf: read the overdue open items from the OP-Liste (A16) as of a date, assign each invoice its next level (1./2./3. Mahnung; an invoice whose 3. Mahnung is issued is terminal), group per debtor, and persist a reviewable DRAFT run. Nothing is booked, rendered or sent: this is the safe half, and the reason an agent or an automation rule may call it without a confirmation. One run per day: re-proposing the same day returns the existing run. A fully paid invoice never appears; a partly paid one appears with its reduced open amount. asOf may look back but never forward; today (its default, and the run date) is the book's calendar day in its time.zone setting. US-A15.20: debtors[].credits names what a customer still has with us in a currency the run asks in (askedMinor; creditMinor free to set off: unallocated money and the part of a credit note beyond its own invoice, less money handed back; prepaidMinor known prepayments, named apart; covers), counted once per customer. The setting dunning.net_credits: warn (default) only names it; skip leaves a customer whose credit covers everything out of the run (leftOut; when that is everyone, runId null with reason credit_covers); ignore checks nothing. netCredits overrides it for this run up to and with its issue, with an optional overrideReason (netCreditsOverride on the run); on a day that already has its run it changes nothing (netCreditsApplied false). Named when there is something to say: notReminded (overdue invoices left out, with why: held_back | accepted_not_booked under dunning.held_back, earlier_letter_waits when the letter of the level before is held and never left; when nobody else is due, runId null with reason all_left_out) and waitingLetters (every invoice on a held letter: its runId and runDate, the level that never left, waitsFor more_time | held_back, feeShared, and wayOut in words). An issued letter that nothing holds counts for its level, sent or not.`,
      ctxSchema({ asOf: STR, netCredits: { type: 'string', enum: [...DUNNING_NET_CREDITS] }, overrideReason: STR, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => proposeDunningRun(ctx, input as never),
    ),
    ctxAction(
      'discard_dunning_run',
      'write:final:internal',
      `Discard a PROPOSED Mahnlauf: remove the draft run and its items and free the day, so a new propose_dunning_run for that date makes a fresh run. Nothing was booked, rendered or sent, so nothing else changes; the discard stays on the audit trail. An issued or sent run is refused invalid_transition: its letters and fee stand, and a wrong fee is reversed by dunning_fee_reverse. Idempotent: a replay, or a second discard of the same run, answers alreadyDiscarded and writes nothing. Another workspace's run is not_found.`,
      ctxSchema({ runId: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => discardDunningRun(ctx, input as never),
    ),
    ctxAction(
      'issue_dunning_run',
      'write:final:books',
      `Issue a proposed Mahnlauf: re-check every item against the OP-Liste as of today (the book's calendar day in its time.zone setting, also the fee's posting date; a settled invoice drops out, any other takes what is owed today, lower or higher than proposed; an agent's waiting issue asks again when an amount rose) AND against the escalation state (one issued reminder per level per invoice: an item another run already issued at this level drops as stale), freeze the items and the Verzugszins note figures (Art. 104 OR, on the invoice principal), and, when the policy books a Mahngebühr, post ONE entry (debit 1100 Debitoren, credit the fee-income account, the fee's VAT split pro rata across each chased invoice's own rate bases per D69). A locked period skips the fee, names it on the run, and the run still issues; calling issue again on that run with a NEW idempotency key BOOKS the skipped fee once the period is open, and the booking never rewrites the letter (D73: the demand froze at issue; the recovered fee joins the next escalation letter or ordinary collection on the OP-Liste). Reusing the ORIGINAL issue key on such a run replays the issue's own answer while the period is still locked, and refuses recovery_needs_its_own_key once it is open (a retry and a recovery are indistinguishable under one key, so the engine refuses rather than guesses; the payload names the remedy). P8: pass confirmed=true or enable the workspace dial. The letters exist from here on via get_dunning_pdf. A mistaken or waived fee is reversed by dunning_fee_reverse, never an edit. US-A15.20: the credit of each customer is looked at again (the value the run was proposed with, else dunning.net_credits; netCredits for this issue only, with an optional overrideReason) and written on the run; under skip a customer whose credit now covers everything leaves the run (leftOut, droppedCredit), and an issue that leaves nobody is nothing_to_issue with reason credit_covers. US-A16.22: droppedLetterWaits names an invoice whose earlier letter is held and never left (way out in notReminded and waitingLetters), droppedLetterTakenBack one whose earlier letter was taken back since the proposal: the next run proposes level 1. Only a level a person chose with dunning_run_edit goes out as chosen. Booking a skipped fee later takes no netCredits (netCreditsApplied false).`,
      ctxSchema({ runId: STR, confirmed: BOOL, netCredits: { type: 'string', enum: [...DUNNING_NET_CREDITS] }, overrideReason: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => issueDunningRun(ctx, input as never),
    ),
    withPrevalidate(ctxAction(
      'dunning_fee_reverse',
      'write:correctable:books',
      `Storniere the Mahngebühr of an ISSUED or SENT Mahnlauf (D169), the ONE correction of a booked dunning fee: posts the faithful A02 reversing entry of the run's single fee entry (OR 957a, dated today, the book's calendar day in its time.zone setting, the D69 VAT trace carried, so the Umsatzsteuer comes back on its Ziffer). The run, its levels and its letters stand (D73: a letter that went out cannot be unsent, and lettersSent on the result counts them); the fee leaves the OP-Liste from today, and in the same transaction every letter not yet sent is re-issued without the fee (D174: its frozen demand drops the fee line; D251: a re-issued letter is a new letter, so a reminder account frozen on its items is resolved again on the letter's date from today's accounts under the mode stored at issue, and may move or lose its payment part, the superseded demand is on the audit trail as refreeze_without_fee; lettersReissuedItemIds names the items), so send_dunning_run mails it. A letter already sent, or whose transport outcome is unknown, stays exactly as it went. The whole run's fee is reversed: it is one aggregate posting. Refusals write nothing: a proposed run is invalid_transition (discard_dunning_run instead); a run without a fee entry is no_fee_booked (feeSkippedReason names a period lock); a fee any live payment settled is fee_settled with paymentIds (reverse_payment first); a fee already reversed, also by a raw Storno from before this verb, is already_reversed naming the mirror; period_locked when today is sealed; reason is optional (D204), a given one rides the mirror description. The raw reverse_entry refuses the fee entry (owned_by dunning_fee_reverse). Requires dun AND post. Idempotent: a replay under the same key answers the stored result. D174: the workspace setting dunning.refreeze decides what happens to the unsent letters: re-issue (default, as above) or hold (D169: nothing is re-frozen and send_dunning_run holds such a letter as fee_reversed); dunning.letter_date decides the date a re-issued letter carries: run_date (default) or today (the day of the re-issue, fixed then, so a later change of the setting re-dates nothing; the run view names each letter's letterDate). refreeze (re-issue|hold) and letterDate (run_date|today) override the setting for this run only, named in the mirror's text and a dunning_run refreeze_override audit row; an optional overrideReason (D204: never required) is added to the text; the result names the rules that applied (refreeze, letterDate) and overridden:true.`,
      ctxSchema(
        {
          runId: STR,
          reason: STR,
          refreeze: { type: 'string', enum: [...DUNNING_REFREEZE_MODES] },
          letterDate: { type: 'string', enum: [...DUNNING_LETTER_DATES] },
          overrideReason: STR,
          idempotencyKey: STR,
        },
        ['runId', 'idempotencyKey'],
      ),
      (ctx, input) => reverseDunningFee(ctx, input as never),
    ), (_ctx, input) => validateRefreezeOverride(input)),
    ctxAction(
      'get_dunning_pdf',
      'read',
      `Render one debtor's reminder letter from an issued Mahnlauf, base64-encoded: the creditor block, the overdue invoice list with days overdue (earlier Mahngebühren itemised separately from the invoice's own open amount), the Mahngebühr, the Verzugszins note, and one Swiss QR payment part PER INVOICE (amount = that invoice's open amount + the fee AS DEMANDED AT ISSUE, reference = the invoice's own QRR/SCOR, so the payment still matches the invoice). The demand FREEZES at issue (D73): every FIGURE renders from the issue-time snapshot, so a reprint states exactly the amounts that were mailed, and a fee recovered after a period lock joins the NEXT escalation letter, never this one; the creditor and debtor blocks are frozen at issue too (D233), and a run issued before that renders today's master data and says so. After the debtor's erasure (contacts_anonymise) the letter is the retained record: only a person holding export reads it, every agent seat and every other caller get permission_denied (reason contact_erased). Nothing is stored. A proposed run has no letter yet.`,
      ctxSchema({ runId: STR, debtorId: STR }, ['runId', 'debtorId']),
      (ctx, input) => renderDunningPdf(ctx, input as never),
    ),
    ctxAction(
      'send_dunning_run',
      'write:final:outbound',
      `Email an issued Mahnlauf's letters, one per debtor, through the configured transport. Settlement is re-checked against the OP-Liste (A16) at the moment of sending: a letter naming ANY invoice that CHANGED since issue (a payment partial OR full, a cancellation, or a credit note) is skipped whole, counted and named by its distinct cause (outcome paid | partially_paid | cancelled | credited, plus a changedItems list and the skippedSettled document ids on the result), because the frozen letter cannot shed an item and must never chase an invoice whose demand is no longer true (US-A15.4); the frozen run record stays untouched (D73). The same re-check rides get_dunning_run, so the Studio warns before a manual download too (the MIT core has no transport). Per-debtor outcomes are recorded (sent, no_email, send_failed, and the four change causes), a retry sends only what has not gone out, and the run turns 'sent' when every debtor's letter has. More time (US-A16.22): a letter naming an invoice whose customer was given more time since is never mailed as it stands, also after the new day; this call takes it back whole (outcome taken_back, takenBack [{debtorId, documentIds, feeReversalEntryId}]), reverses its booked fee with an entry of its own (needs post), and the next proposal starts from the agreed day; it needs no transport for that: without one the other letters answer needs_email_config or needs_email_transport and stay as they are. The fee of a run is one entry: a letter that shares it with letters not taken back stays held (outcome more_time, heldForMoreTime with reason fee_shared, or the refusal of the reversal); reverse the fees of the run with dunning_fee_reverse and send again, as wayOut says. The hold is asked again before each letter: agreed_while_sending names one agreed on during this call, which the next send takes back. Degrades honestly: needs_email_config when no transport exists, needs_email_transport when one is configured but not wired, and a debtor without an email keeps a downloadable PDF. P8: outbound is draft-by-default, pass confirmed=true or enable the workspace dial.`,
      ctxSchema({ runId: STR, confirmed: BOOL, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => sendDunningRun(ctx, input as never),
    ),
    // D254 item 5: a letter sent by post counts like an emailed one. PERSON ONLY (`human-only`): only a person knows
    // the envelope went out, so the engine refuses every governed seat and no rule may fire it.
    ctxAction(
      'mark_dunning_letter_posted',
      'write:final:human-only',
      `Record that one debtor's reminder letter of an issued Mahnlauf went out by post (D254 item 5): the person downloaded the PDF (get_dunning_pdf) and mailed it. postedOn is the day it went into the post (YYYY-MM-DD, default today, the book's calendar day in its time.zone setting; never after today, never before the run's own letter date). A letter whose email outcome is unknown (dispatching) can be posted too: the posting is then when it left, and an email the relay confirms later is recorded (its dispatch row and a delivered_after_posting audit row) but never moves its sent_at. The letter then counts as sent everywhere: send_dunning_run never emails it too (already_sent), a fee reversal never re-issues it, the run turns sent once every letter has left, the Verzugszins start under dunning.interest_first_reminder = sent counts from postedOn, and the liquidity forecast reads it under liquidity.reminder_counts_when (sent_or_posted, the default, and issued count it; emailed_only counts it only once an email of it is confirmed, and an email still on the wire follows liquidity.unconfirmed_reminder). The run view names postedOn and emailedOn per letter, and emailUnsettled when it was posted while its email was on the wire and that email never settled (it may have arrived too). One append-only dunning_posting row per item and one audit row per item. PERSON ONLY: an agent seat and the system actor are refused human_only. A letter whose invoices changed since issue (paid, partially paid, credited, cancelled, or a reversed fee it still demands; the send_dunning_run check, as of postedOn), or one posted on a day before a fee reversal re-froze it without the fee (cause letter_refrozen: the paper that went out still carried the fee; under either dunning.letter_date value), is refused changed_since_issue with changedItems [{documentId, reason}] and needs: reason; a person may still record it with reason (non-empty, else invalid_input), kept on the posting and audited per item as posted_despite_changes; the answer names changedItems and reason. A letter taken back is letter_taken_back; one held because the customer has more time is letter_held_for_more_time, with or without a reason, when postedOn is after the day of the agreement (send_dunning_run takes it back); posted on that day or earlier it is changed_since_issue with cause more_time, and a reason records it. Refusals write nothing: a proposed run is illegal_transition; a debtor without a letter in the run is not_found; a letter already emailed is already_sent, one already posted already_posted (with its postedOn); a postedOn after today or before the run's letter date is invalid_input. Idempotent: a replay under the same key answers the stored result, and a letter is posted at most once under any key.`,
      ctxSchema({ runId: STR, debtorId: STR, postedOn: { ...STR, format: 'date' }, reason: STR, idempotencyKey: STR }, ['runId', 'debtorId', 'idempotencyKey']),
      (ctx, input) => markDunningLetterPosted(ctx, input as never),
    ),
    ctxAction(
      'list_dunning_runs',
      'read',
      `The Mahnlauf history, newest first: each run's date, status (proposed/issued/sent), item and debtor counts, highest level, and whether a fee was booked or skipped by a period lock. Filter by status or date range. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here. Reads only.`,
      ctxSchema({ status: STR, from: STR, to: STR, savedViewId: STR }),
      (ctx, input) => listDunningRuns(ctx, input as never),
    ),
    ctxAction(
      'get_dunning_run',
      'read',
      `Read one Mahnlauf in full: every item (invoice, debtor, level, open amount, Mahngebühr, Verzugszins note, days overdue) and the per-debtor letter groups with their send outcomes and the party snapshot frozen at issue. For an erased debtor the snapshot is null with snapshotRefused (permission_denied, reason contact_erased) unless the caller is a person holding export. Reads only.`,
      ctxSchema({ runId: STR }, ['runId']),
      (ctx, input) => getDunningRun(ctx, input as never),
    ),
  ];
}
