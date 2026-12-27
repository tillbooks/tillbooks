/**
 * A15's write path: propose, issue, send. The escalation state machine lives HERE and nowhere else
 * (§6b fixed: A16 reads it, G01 fires these verbs, nobody forks it).
 *
 * THE THREE MOMENTS, and what each one is allowed to touch:
 *
 *  - **propose** reads A16's OWN `listOpenItems` derivation (never a fork; overdue-ness is an as-of
 *    statement decided from ledger dates, D64) and persists a reviewable draft. It writes nothing to
 *    the ledger, renders nothing, sends nothing, and is therefore safe by construction: the reason
 *    it needs no P8 gate and stays automatable without one.
 *  - **issue** is the commitment. It re-checks every item against A16 AS OF THE ISSUE DAY first, so
 *    an invoice paid between propose and issue drops out and any other is restated: "never chase a
 *    paid invoice" (US-A15.4) is enforced at the last write before a letter exists, not only at the
 *    draft. Then it freezes the items, computes the display-only Verzugszins note (Art. 104 OR,
 *    never posted), and, when the config books a Mahngebühr, posts ONE aggregate entry through A02
 *    `postEntry` (P3, `source='dunning'`): debit 1100 Debitoren, credit the configured fee-income
 *    account, VAT through A05's one code path. §H-PERIOD: a locked period skips the FEE, named on
 *    the run, and the run still issues, because a letter is not a posting.
 *  - **send** is the only outward-facing act. It is P8-gated (`confirmed` or the workspace dial,
 *    the `send_invoice` idiom), degrades honestly when no transport is wired (P9:
 *    `needs_email_config` / `needs_email_transport`), and records a per-debtor outcome so a retry
 *    sends only what has not gone out. The transport call runs OUTSIDE any transaction with a
 *    committed `dispatching` marker before it, A11's m-1 lesson: a crash between the transport and
 *    the bookkeeping must read as UNKNOWN, never as "nothing was sent". And it re-checks A16 one
 *    more time: issue was the last WRITE before a letter existed, but send is the last moment
 *    before one leaves, so a letter naming an invoice settled since issue is skipped by name
 *    (US-A15.4 again; D73 keeps the frozen record, the transport is what the settlement revokes).
 *
 * Level semantics: an item's CURRENT level is the highest level any ISSUED run carries for its
 * document (as of the proposal date). The next reminder is current + 1; a document whose level-3
 * reminder is issued is terminal (the next step is Betreibung, out of this suite's scope). A
 * proposed-but-never-issued run asserts nothing: only issue advances an item's level, because only
 * issue produces the letter the level claims was sent.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, requireString } from '../ledger/inputGuards.js';
import { listOpenItems } from '../debtors/index.js';
import type { OpenItem } from '../debtors/index.js';
import { withDueDayAgreedNow } from '../debtors/dueDay.js';
import { splitHeldBack } from './heldBack.js';
import { holdMark } from './heldLetter.js';
import { besideTheRun, withoutHeldLetter } from './notReminded.js';
import { lettersHeldForMoreTime, takeBackLetters } from './takeBack.js';
import type { TakeBackResult } from './takeBack.js';
import { buildVatLines } from '../vat/index.js';
import { vatCodeOfTheDay } from '../vat/generatedLineTax.js';
import type { VatJournalLine } from '../vat/index.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import {
  dunningLevelsOf,
  dunningRefreezeOf,
  dunningLetterDateOf,
  validateRefreezeOverride,
} from './config.js';
import type { DunningRefreezeMode, DunningLetterDate } from './config.js';
import { interestInputs, noteFor } from './interest.js';
import type { InterestInputs } from './interest.js';
import { feePaymentsOf, reversedByVerb, verbFeeMirrorKey } from './feeChain.js';
import { TEMPLATE_LOCALES } from '../customization/documentTemplates.js';
import type { DunningLevelConfig } from './config.js';
import { renderDunningPdf, recordCurrentAccountUse, recordReminderAccountAttempt, reminderAccountAtIssue, reissueReminderAccounts } from './pdf.js';
import { recordDeliveryAfterPosting } from './posted.js';
import { chaseableItems, highestIssuedLevelDate, dueLevel, issueCheck, issuedLevels, principalOf } from './issueCheck.js';
import type { IssueDrop } from './issueCheck.js';
import { askOf, creditMarks, netCreditsOf, recordNetCreditsOverride, runNetCreditsOf, validateNetCreditsOverride, writeCreditMarks } from './credit.js';
import type { DunningCreditMark, DunningNetCredits } from './credit.js';
import {
  readRun,
  runView,
  dunningRunChangesSinceIssue,
  leftOutAtIssue, risenAtIssue,
  feePostingChain,
  feeReversalOf,
  REFREEZE_WITHOUT_FEE_ACTION,
  REFREEZE_WITHOUT_FEE_REDATED_ACTION,
} from './reads.js';
import type { PartySnapshot } from './reads.js';
import { reverseOwnedEntry, DUNNING_FEE_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import type { RunRow, ItemRow, DunningItemChange } from './reads.js';
// G05: freeze the default template (id + snapshot) at issue, the same moment the figures freeze.
import { freezeRenderedTemplate } from '../customization/documentTemplates.js';
import { loggedMail, mailTextOf, recordDispatch, type MailText } from '../customization/dispatch.js';
// D255 item 1: the content pin reads what an issue fills an item with through this port (a static import of this
// engine from the pin would make a module cycle); provided below, once, as the module loads.
import { provideDunningIssueFills } from '../agent/dunningIssueFills.js';
import { dayInZone, workZone } from '../time/day.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';

/**
 * The journal source only this module writes (`postEntry`'s §H-ENUM carries it). Deliberately
 * absent from `POST_ENTRY_SOURCES` in `src/api/registry.ts`, the A17 `purchase` precedent: an
 * agent cannot forge an entry claiming to be a Mahngebühr with no dunning run behind it.
 */
export const DUNNING_SOURCE = 'dunning';

// D252 critic F5: the Verzugszins note (its figure, its start, the first reminder it counts from) lives in the leaf
// `./interest.ts`, the one source the content pin of an agent proposal reads too.
export { interestNoteMinor } from './interest.js';

/**
 * D233 (US-A15.7, decision 2): the party blocks of one debtor's letter as they stand at this moment, the
 * snapshot `issue_dunning_run` freezes on every item of the debtor's group. Null when the workspace has no
 * creditor block or the contact is gone.
 */
function partySnapshotNow(ctx: WorkspaceContext, debtorId: string): PartySnapshot | null {
  const ws = ctx.store.db
    .prepare('SELECT creditor_name, creditor_address, creditor_iban FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as
    | { creditor_name: string | null; creditor_address: string | null; creditor_iban: string | null }
    | undefined;
  if (ws === undefined || ws.creditor_name === null || ws.creditor_address === null) return null;
  const contact = ctx.store.db
    .prepare(
      `SELECT name, address_street, address_house_no, address_zip, address_city, address_country, email, lang
         FROM contact WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, debtorId) as
    | {
        name: string;
        address_street: string | null;
        address_house_no: string | null;
        address_zip: string | null;
        address_city: string | null;
        address_country: string | null;
        email: string | null;
        lang: string | null;
      }
    | undefined;
  if (contact === undefined) return null;
  const addr = JSON.parse(ws.creditor_address) as {
    street?: string;
    buildingNo?: string;
    zip?: string;
    town?: string;
    country?: string;
  };
  return {
    v: 1,
    creditor: {
      name: ws.creditor_name,
      street: addr.street ?? null,
      buildingNo: addr.buildingNo ?? null,
      postalCode: addr.zip ?? '',
      town: addr.town ?? '',
      country: addr.country ?? '',
    },
    creditorIban: ws.creditor_iban,
    debtor: {
      name: contact.name,
      street: contact.address_street,
      buildingNo: contact.address_house_no,
      postalCode: contact.address_zip ?? '',
      town: contact.address_city ?? '',
      country: contact.address_country ?? '',
    },
    debtorEmail: contact.email,
    locale: contact.lang !== null && TEMPLATE_LOCALES.includes(contact.lang) ? contact.lang : 'de-CH',
  };
}

provideDunningIssueFills({ partySnapshotNow, reminderAccountAtIssue, leftOutAtIssue, risenAtIssue, netCreditsOf: runNetCreditsOf });

/** The P8 outbound approval dial, the same `workspace.posting_auto_issue` column A11 reads. */
function autoSendEnabled(ctx: WorkspaceContext): boolean {
  const row = ctx.store.db
    .prepare('SELECT posting_auto_issue AS v FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { v: number | null } | undefined;
  return row?.v === 1;
}

/** The configured relay MODE, which is a setting and never by itself a transport (A11's rule). */
function configuredRelayMode(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT email_relay AS mode FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { mode: string | null } | undefined;
  return row?.mode == null || row.mode.length === 0 ? null : row.mode;
}

interface Candidate {
  documentId: string;
  debtorId: string;
  number: string | null;
  dueDate: string | null;
  currency: string;
  /** The full claim the letter states: `principalMinor` plus the BOOKED fees still open, linked credit notes taken off (`askOf`). */
  overdueMinor: number;
  /** The invoice's own open amount: the escalation and Art. 104 interest base (C3/C5). */
  principalMinor: number;
  daysOverdue: number;
  level: 1 | 2 | 3;
  feeMinor: number;
  interestMinor: number | null;
  /** D233 (US-A15.8): the level's payment window, frozen at issue. */
  deadlineDays: number;
  /** D233 (US-A15.9): the first day the note counts, and the days counted. */
  interestFrom: string | null;
  interestDays: number | null;
}

/** Assign each chaseable item its next level, or drop it (not yet at threshold, or terminal). */
function assignLevels(
  items: readonly OpenItem[],
  current: ReadonlyMap<string, number>,
  levels: readonly DunningLevelConfig[],
  baseCurrency: string,
  prevLevelIssueDates: ReadonlyMap<string, string | null>,
  asOf: string,
  interest: InterestInputs,
  ctx: WorkspaceContext,
): Candidate[] {
  const out: Candidate[] = [];
  for (const item of items) {
    const next = dueLevel(item, current, prevLevelIssueDates, asOf, levels);
    if (next === null) continue;
    const cfg = levels[next - 1]!;
    // The fee is configured in Rappen of the BASE currency, so it attaches to base-currency items
    // only: a EUR reminder never carries a silently unconverted franc figure. Config validation
    // guarantees a positive fee books (C6); the belt here keeps a pre-validation row harmless.
    const feeMinor =
      item.currency === baseCurrency && cfg.bookFee && cfg.feeIncomeAccountId !== null ? cfg.feeMinor : 0;
    const principalMinor = principalOf(item);
    // D233 (US-A15.9): the note counts from `dunning.interest_from`'s anchor to the letter date (the
    // run date, `asOf`), never from the due date unless the setting says so.
    const note = noteFor(ctx, interest, cfg, item.documentId as string, item.dueDate, asOf, principalMinor);
    out.push({
      documentId: item.documentId as string,
      debtorId: item.customerId as string,
      number: item.number,
      dueDate: item.dueDate,
      currency: item.currency,
      overdueMinor: askOf(item, 0),
      principalMinor,
      daysOverdue: item.daysOverdue,
      level: next,
      feeMinor,
      // Art. 104 OR: interest on the PRINCIPAL in Verzug, never on a Mahngebühr (C5).
      interestMinor: note.interestMinor,
      interestFrom: note.interestFrom,
      interestDays: note.interestDays,
      deadlineDays: cfg.deadlineDays,
    });
  }
  return out;
}

/**
 * US-A15.20: the marks of a set of lines, and the lines left once `skip` has taken out the customers whose credit covers
 * everything asked of them in a currency. `items` is A16 unfiltered: the credit stands on rows no reminder chases.
 */
function applyCredits(
  ctx: WorkspaceContext,
  mode: DunningNetCredits,
  items: readonly OpenItem[],
  candidates: readonly Candidate[],
): { kept: Candidate[]; marks: DunningCreditMark[]; leftOut: DunningCreditMark[] } {
  if (mode === 'ignore') return { kept: [...candidates], marks: [], leftOut: [] };
  const rows = new Map(items.filter((i) => i.kind === 'document' && i.documentId !== null).map((i) => [i.documentId as string, i]));
  const all = creditMarks(ctx, items, candidates.flatMap((c) => {
    const row = rows.get(c.documentId);
    return row === undefined ? [] : [{ documentId: c.documentId, debtorId: c.debtorId, currency: c.currency, minor: askOf(row, c.feeMinor) }];
  }));
  const leftOut = mode === 'skip' ? all.filter((m) => m.covers) : [];
  const gone = new Set(leftOut.flatMap((m) => m.documentIds));
  return { kept: candidates.filter((c) => !gone.has(c.documentId)), marks: all.filter((m) => !leftOut.includes(m)), leftOut };
}

export interface ProposeDunningRunInput {
  asOf?: string;
  /** US-A15.20: this run only, up to and with its issue, instead of the setting `dunning.net_credits`; audited, with the reason when given. */
  netCredits?: string;
  overrideReason?: string;
  idempotencyKey?: string;
}

/**
 * Propose a Mahnlauf: the reviewable draft (US-A15.2, US-A15.5).
 *
 * §H-IDEMPOTENT twice over: the store's side table replays a completed call byte-identically, and
 * the run is STRUCTURALLY keyed on `run_date` (one run per workspace per day, held by a UNIQUE
 * index), so re-proposing the same day under a fresh key returns the existing run rather than
 * minting a rival. A future `asOf` is refused: a letter must never chase a day that has not
 * happened, the same clamp D50 put on the automation tick.
 */
export function proposeDunningRun(ctx: WorkspaceContext, input: ProposeDunningRunInput): Result {
  const guard = requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalDate(input.asOf, 'asOf') ?? validateNetCreditsOverride(input);
  if (guard) return guard;
  const key = input.idempotencyKey as string;

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'propose_dunning_run');
  if (replayed !== undefined) return replayed;

  // The owner's answer after the D254 landing (08.12.2026): today is the book's calendar day in its own `time.zone`
  // (D172), so a run proposed just after local midnight carries the new local day, whatever the UTC date still says.
  const today = dayInZone(workZone(ctx), ctx.clock.now());
  const asOf = input.asOf ?? today;
  if (asOf > today) return err('invalid_input', { field: 'asOf', reason: 'asOf_in_future' });

  // Everything the proposal decides from is read under the write lock: another process may propose the same day, issue a
  // run, take a payment or agree on more time until then. Answering the run that is there writes nothing and is not remembered.
  return underLock(ctx, key, 'propose_dunning_run', () => {
    const existing = ctx.store.db
      .prepare('SELECT * FROM dunning_run WHERE workspace_id = ? AND run_date = ?')
      .get(ctx.workspaceId, asOf) as RunRow | undefined;
    if (existing !== undefined) {
      // One run per day: a value asked for now does not change the run that is there, and the answer says so.
      throw new IssueAbort(ok({ ...runView(ctx, existing), existing: true, ...(input.netCredits !== undefined ? { netCreditsApplied: false } : {}) }));
    }

    const open = listOpenItems(ctx, { asOf });
    if (!open.ok) throw new IssueAbort(open);
    const levelsNow = dunningLevelsOf(ctx);
    const netCredits = (input.netCredits as DunningNetCredits | undefined) ?? netCreditsOf(ctx);
    // D344: what `dunning.held_back` leaves out, and the letters that still wait to be taken back, named in the answer.
    const left = besideTheRun(ctx, open.items as OpenItem[], asOf);
    const issued = issuedLevels(ctx);
    const { chased } = splitHeldBack(ctx, chaseableItems(withDueDayAgreedNow(ctx, open.items as OpenItem[], asOf)));
    const due = assignLevels(
      withoutHeldLetter(ctx, open.items as OpenItem[], chased, issued),
      issued,
      levelsNow,
      baseCurrencyOf(ctx),
      highestIssuedLevelDate(ctx),
      asOf,
      interestInputs(ctx, levelsNow),
      ctx,
    );
    const { kept: candidates, leftOut } = applyCredits(ctx, netCredits, open.items as OpenItem[], due);

    if (candidates.length === 0) {
      // Scope degradation (P9): nothing overdue is an empty answer, not an error and not a row. A
      // run with no items would be a letterless letter batch blocking the day's UNIQUE slot.
      // US-A15.20: something is late, and every customer it concerns has enough with us. That is not «nothing overdue».
      if (leftOut.length > 0) {
        // Nobody is reminded because of a one-time choice: that stays on record although there is no run to hold it.
        if (input.netCredits !== undefined) recordNetCreditsOverride(ctx, null, netCredits, input.overrideReason);
        return ok({ runId: null, proposed: false, items: [], asOf, reason: 'credit_covers', leftOut, ...left });
      }
      return ok({ runId: null, proposed: false, items: [], asOf, reason: left.notReminded !== undefined ? 'all_left_out' : 'nothing_overdue', ...left });
    }
    const now = ctx.clock.now();
    const runId = ctx.ids.next('dun');
    ctx.store.db
      .prepare(
        `INSERT INTO dunning_run (id, workspace_id, run_date, status, created_by, created_at)
         VALUES (?, ?, ?, 'proposed', ?, ?)`,
      )
      .run(runId, ctx.workspaceId, asOf, ctx.actor, now);
    const insert = ctx.store.db.prepare(
      `INSERT INTO dunning_item
         (id, workspace_id, run_id, document_id, debtor_id, level, currency, overdue_minor,
          principal_minor, fee_minor, days_overdue, due_date, number, interest_minor,
          deadline_days, interest_from, interest_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const c of candidates) {
      insert.run(
        ctx.ids.next('dit'),
        ctx.workspaceId,
        runId,
        c.documentId,
        c.debtorId,
        c.level,
        c.currency,
        c.overdueMinor,
        c.principalMinor,
        c.feeMinor,
        c.daysOverdue,
        c.dueDate,
        c.number,
        c.interestMinor,
        c.deadlineDays,
        c.interestFrom,
        c.interestDays,
      );
    }
    writeCreditMarks(ctx, runId, 'left_out', leftOut);
    if (input.netCredits !== undefined) recordNetCreditsOverride(ctx, runId, netCredits, input.overrideReason);
    const row = ctx.store.db
      .prepare('SELECT * FROM dunning_run WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, runId) as RunRow;
    return ok({ ...runView(ctx, row), proposed: true });
  });
}

export interface DiscardDunningRunInput {
  runId?: string;
  idempotencyKey?: string;
}

/**
 * D161.3: discard a PROPOSED Mahnlauf and free its day.
 *
 * A run is keyed one per workspace per day (`dunning_run_per_day`), so a wrong proposal (the wrong
 * date, invoices that should have waited) used to block the day: re-proposing returned the same run,
 * and the only exit was to issue letters nobody wanted. A proposed run has booked, rendered and sent
 * nothing (that is the whole point of the split, US-A15.5), so discarding it removes the run and its
 * items, and the discard itself stays on the audit trail (`dunning_run` / `discard`). An issued or sent
 * run is refused `invalid_transition`: its letters and fee stand, and a wrong fee is corrected by
 * `dunning_fee_reverse` (D169, §H-AUDIT).
 *
 * §H-IDEMPOTENT: a replay under the same key answers the stored result; a second discard of the same
 * run under a new key reads the audit trail and answers `alreadyDiscarded` without writing. §H-TENANT:
 * every read is scoped to `ctx.workspaceId`, so another workspace's run, live or discarded, is
 * `not_found` and never learns it existed.
 */
export function discardDunningRun(ctx: WorkspaceContext, input: DiscardDunningRunInput): Result {
  const guard = requireString(input.runId, 'runId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const runId = input.runId as string;
  const key = JSON.stringify([runId, input.idempotencyKey as string]);

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'discard_dunning_run');
  if (replayed !== undefined) return replayed;

  const run = readRun(ctx, runId);
  if (run === undefined) {
    const discarded = ctx.store.db
      .prepare(
        "SELECT 1 AS hit FROM audit_log WHERE workspace_id = ? AND entity_kind = 'dunning_run' AND entity_id = ? AND action = 'discard' LIMIT 1",
      )
      .get(ctx.workspaceId, runId);
    if (discarded !== undefined) return ok({ runId, discarded: true, alreadyDiscarded: true });
    return err('not_found', { runId });
  }
  if (run.status !== 'proposed') {
    return err('invalid_transition', { runId, from: run.status, reason: 'only_a_proposed_run_can_be_discarded' });
  }

  // Critic F1: the checks above are a fast answer, never the authority. The run may be issued between
  // them and this transaction (another caller, a G01 rule), so the transaction re-reads the run under
  // the write lock, deletes the RUN row first and only while it is still `proposed`, and throws to roll
  // back (no item touched, no audit row, nothing remembered under the key) when it no longer is.
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'discard_dunning_run', () => {
      const current = readRun(ctx, runId);
      if (current === undefined) throw new DiscardRefused(err('not_found', { runId }));
      if (current.status !== 'proposed') {
        throw new DiscardRefused(err('invalid_transition', { runId, from: current.status, reason: 'only_a_proposed_run_can_be_discarded' }));
      }
      // The run row goes first, guarded on its status; its items reference it, so the foreign-key
      // check waits for the commit (it resets itself at the end of the transaction).
      ctx.store.db.pragma('defer_foreign_keys = ON');
      const removed = ctx.store.db
        .prepare("DELETE FROM dunning_run WHERE workspace_id = ? AND id = ? AND status = 'proposed'")
        .run(ctx.workspaceId, current.id).changes;
      if (removed === 0) {
        throw new DiscardRefused(err('invalid_transition', { runId, reason: 'only_a_proposed_run_can_be_discarded' }));
      }
      ctx.store.db.prepare('DELETE FROM dunning_credit WHERE workspace_id = ? AND run_id = ?').run(ctx.workspaceId, current.id);
      const items = ctx.store.db
        .prepare('DELETE FROM dunning_item WHERE workspace_id = ? AND run_id = ?')
        .run(ctx.workspaceId, current.id).changes;
      ctx.audit.record({ entityKind: 'dunning_run', entityId: current.id, action: 'discard', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ runId: current.id, discarded: true, runDate: current.run_date, itemsDiscarded: items });
    });
  } catch (e) {
    if (e instanceof DiscardRefused) return e.result;
    throw e;
  }
}

/** Thrown inside the discard's transaction to roll it back and answer `result` instead (critic F1). */
class DiscardRefused extends Error {
  constructor(readonly result: Result) {
    super('discard_refused');
    this.name = 'DiscardRefused';
  }
}

export interface IssueDunningRunInput {
  runId?: string;
  /** US-A15.20: this issue only, instead of the setting `dunning.net_credits`; audited, with the reason when given. */
  netCredits?: string;
  overrideReason?: string;
  confirmed?: boolean;
  idempotencyKey?: string;
}

/** One item's fee with its posting target: the unit the D69 split runs over. */
interface FeeAttribution {
  documentId: string;
  feeMinor: number;
  accountId: string;
}

/**
 * The chased invoice's rate bases (D69): its line totals grouped by tax code, the weights the fee's
 * VAT splits across. An invoice with no positive line total (defensive; issue only chases open
 * invoices) weighs everything on one code-less base, which books the fee without VAT rather than
 * inventing a rate. A deposit is no supply, so it weighs nothing (J02 US-J02.10).
 */
function feeVatWeights(
  ctx: WorkspaceContext,
  documentId: string,
): { taxCode: string | null; weightMinor: number }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT tax_code AS taxCode, SUM(line_total_minor) AS weightMinor
         FROM document_line
        WHERE workspace_id = ? AND document_id = ?
          AND NOT EXISTS (SELECT 1 FROM container_deposit cd WHERE cd.workspace_id = document_line.workspace_id AND cd.document_id = document_line.document_id AND cd.position = document_line.position)
        GROUP BY tax_code
        ORDER BY tax_code`,
    )
    .all(ctx.workspaceId, documentId) as { taxCode: string | null; weightMinor: number }[];
  const positive = rows.filter((r) => r.weightMinor > 0);
  return positive.length === 0 ? [{ taxCode: null, weightMinor: 1 }] : positive;
}

/**
 * Split one integer amount across weights, largest remainder, so the shares sum EXACTLY to the
 * total (P2: round once, never leak a Rappen).
 */
function splitProRata<T extends { weightMinor: number }>(
  totalMinor: number,
  weights: readonly T[],
): (T & { shareMinor: number })[] {
  const weightSum = weights.reduce((n, w) => n + w.weightMinor, 0);
  const shares = weights.map((w) => {
    const exact = (totalMinor * w.weightMinor) / weightSum;
    const floor = Math.floor(exact);
    return { ...w, shareMinor: floor, remainder: exact - floor };
  });
  let leftover = totalMinor - shares.reduce((n, s) => n + s.shareMinor, 0);
  // Largest fractional remainder first; ties resolve by input order, which is stable (ORDER BY).
  const byRemainder = [...shares].sort((a, b) => b.remainder - a.remainder);
  for (const share of byRemainder) {
    if (leftover <= 0) break;
    share.shareMinor += 1;
    leftover -= 1;
  }
  return shares;
}

/**
 * The fee entry's lines (D69, owner-decided 31.07.2026): each item's Mahngebühr splits pro rata
 * across ITS OWN invoice's rate bases and resolves through A05's one code path, so a mixed
 * 8.1%/3.8% invoice taxes its fee in the same proportion, and an exempt supply's fee books no VAT
 * at all. The first build booked one aggregate line at a configured code, which is the stated ESTV
 * rule's opposite (critic C9). Shares are grouped by (account, code) afterwards so the entry stays
 * compact; per-document attribution stays on the `dunning_item` rows.
 *
 * A refusal is RETURNED: a caller inside `rememberIdempotent` throws it, else it would be memoised as the key's
 * permanent answer.
 */
function buildFeeLines(
  ctx: WorkspaceContext,
  attributions: readonly FeeAttribution[],
  debtorAccountId: string,
  today: string,
): VatJournalLine[] | Result {
  const groups = new Map<string, { accountId: string; taxCode: string | null; totalMinor: number }>();
  for (const attribution of attributions) {
    const weights = feeVatWeights(ctx, attribution.documentId);
    for (const share of splitProRata(attribution.feeMinor, weights)) {
      if (share.shareMinor <= 0) continue;
      const groupKey = `${attribution.accountId} ${share.taxCode ?? ''}`;
      const group = groups.get(groupKey) ?? {
        accountId: attribution.accountId,
        taxCode: share.taxCode,
        totalMinor: 0,
      };
      group.totalMinor += share.shareMinor;
      groups.set(groupKey, group);
    }
  }
  let lines: VatJournalLine[] = [];
  try {
    for (const g of groups.values()) {
      lines = lines.concat(
        buildVatLines(ctx, {
          direction: 'output',
          counterAccount: debtorAccountId,
          revenueOrExpenseAccount: g.accountId,
          amountMinor: g.totalMinor,
          amountIsGross: true,
          // The fee is of today: after the VAT duty ended it carries no VAT, whatever the invoice chased bore.
          taxCode: vatCodeOfTheDay(ctx, g.taxCode, today),
          supplyDate: today,
        }),
      );
    }
  } catch (e) {
    // A code that will not resolve on the fee is the chased invoice's own data defect, named as
    // such: never a crash, and never a silently untaxed posting.
    return err('fee_tax_unresolvable', { reason: e instanceof Error ? e.message : String(e) });
  }
  return lines;
}

/** The 1100 Debitoren account id, or the structured reason it is absent. */
function receivableAccount(ctx: WorkspaceContext): { id: string } | Result {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, ROLE_ACCOUNT_NUMBER.receivable) as { id: string } | undefined;
  return row === undefined ? err('missing_account', { number: ROLE_ACCOUNT_NUMBER.receivable }) : row;
}

/**
 * Issue a proposed run (US-A15.3): re-verify against A16 AND against the escalation state, freeze,
 * book the fee when configured.
 *
 * THE ESCALATION GUARD LIVES HERE, at the last write before a letter exists (critic C1). The run
 * state machine (`proposed -> issued`) protects the RUN; the invariant that matters protects the
 * INVOICE: **one issued reminder per level per document**. Two live drafts over the same invoice
 * are both legal (one run per day, by design); the SECOND one to reach issue finds the level
 * already issued and drops the item, and a run whose items all drop refuses with
 * `nothing_to_issue`. Prose never held this; this predicate does.
 *
 * ORDER, because the fee posting is the one irreversible-by-edit act (its correction is a reversing
 * entry): every guard runs first, the re-checks run second, and the fee entry and the status flip
 * commit in ONE transaction, so a run can never be `issued` without its fee nor carry a fee
 * without being issued. §H-PERIOD is the one exception, decided by the spec: a locked period skips
 * the FEE (named on the run as `fee_skipped_reason`) and the run still issues; calling
 * `issue_dunning_run` again once the period is open BOOKS the skipped fee (critic C8: skipped must
 * never mean destroyed), which is the recovery branch below.
 */
export function issueDunningRun(ctx: WorkspaceContext, input: IssueDunningRunInput): Result {
  const guard = requireString(input.runId, 'runId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const badOverride = validateNetCreditsOverride(input);
  if (badOverride) return badOverride;
  const key = input.idempotencyKey as string;
  const scopedKey = JSON.stringify([input.runId, key]);
  // THE ISSUE AND THE RECOVERY ARE TWO QUESTIONS ON ONE VERB, so they get two memo namespaces.
  //
  // This verb serves both: an issue while the run is `proposed`, and C8's fee recovery afterwards.
  // Under a single namespace a caller who reused the ISSUE's key for the recovery was answered from
  // the issue's memo, `{ok:true}` with the skipped fee still unbooked, and neither the caller nor
  // the ledger showed a trace. The Studio was fixed to mint a second key, which protects the Studio
  // and nothing else: an MCP agent, a G01 rule or a REST caller reusing the run's issue key hit the
  // same silent no-op, because the recall below was the verb's FIRST act and ran before the branch
  // that routes to the recovery. Naming the intent here is what makes every caller safe.
  //
  // This is the SIXTH instance of the two-questions-one-key class in this codebase (four of the
  // prior five are listed in `app/src/lib/idempotency.ts`, all client-side, and the fifth was this
  // verb's own first repair). The rule generalises: a key names a QUESTION, and a verb that answers
  // two questions needs two namespaces, whichever layer it sits in.
  //
  // AND WHERE TWO NAMESPACES ARE NOT ENOUGH, WHICH IS HERE. The first repair routed by the run's
  // state: consult the recovery memo always, the issue memo only when the call is not a recovery.
  // That fixed the silence and broke §H-IDEMPOTENT, because `recovering` stays true for the whole
  // life of a deferred-fee run, so the issue's OWN replay stopped reaching its memo and fell into
  // the recovery: one unchanged key answered `ok` and then `period_locked`, and once the period
  // reopened that same replay BOOKED the fee (critic probes V1 and V2).
  //
  // Consulting both memos unconditionally does not work either, and this is the load-bearing fact:
  // **a caller retrying its issue and a caller asking for a recovery send byte-identical input.**
  // Same workspace, same verb, same runId, same key. No ordering of two memos can tell them apart,
  // so any routing rule here is a GUESS about intent, and the guess moves money.
  //
  // So the ambiguity is REFUSED rather than resolved. The original defect was never "the engine
  // failed to recover", it was SILENCE: `{ok:true}` with nothing booked and no trace. A structured
  // refusal naming the remedy cures the silence for every caller, and keeps an unchanged key from
  // ever acquiring a new effect. It is the posture this engine takes everywhere else
  // (`needs_confirmation`, `needs_fee_income_account`).
  const recoverKey = JSON.stringify([input.runId, key, 'recover']);

  // The run is read BEFORE any recall, because which question this call is asking is a property of
  // the run's state, not of the key.
  const run = readRun(ctx, input.runId as string);
  if (run === undefined) return err('not_found', { runId: input.runId });
  const recovering = run.status !== 'proposed' && run.fee_skipped_reason === 'period_locked';

  // A recovery's own memo answers FIRST and unconditionally, because a successful recovery CLEARS
  // `fee_skipped_reason`: by the time it replays, the state that routed the original call is gone,
  // and `recovering` reads false for the very call that wrote the memo.
  const replayedRecovery = ctx.store.recallIdempotent<Result>(ctx.workspaceId, recoverKey, 'issue_dunning_run');
  if (replayedRecovery !== undefined) return replayedRecovery;
  const replayedIssue = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'issue_dunning_run');

  if (run.status !== 'proposed') {
    // C8: a run whose fee was skipped by a period lock is RECOVERABLE, not stranded. Re-issuing it
    // books the skipped fee once the period allows; everything else about the run stands.
    if (recovering) {
      if (replayedIssue !== undefined) {
        // The key already names this run's ISSUE, so this call is ambiguous by construction. It is
        // either that issue's retry or a recovery request, and nothing in the input distinguishes
        // them.
        //
        // While the period is STILL LOCKED there is nothing to disambiguate: the recovery could not
        // book anyway, so the issue's memo is the whole truth and is replayed. It is not a silent
        // no-op, because it carries `feeSkippedReason: 'period_locked'`, which is exactly why the
        // fee is not on the ledger.
        //
        // Once the period is open the two readings diverge on whether money moves, and the engine
        // refuses to pick. Naming the remedy is what makes the refusal actionable: a recovery asked
        // for under its own key is unambiguous and goes through.
        const today = dayInZone(workZone(ctx), ctx.clock.now());
        const fee = skippedFeeLines(ctx, run, today);
        const periodOpen = Array.isArray(fee) ? assertOpenForLines(ctx, today, fee) : ctx.periods.assertOpen(today);
        if (!periodOpen.ok) return replayedIssue;
        return err('recovery_needs_its_own_key', {
          runId: run.id,
          reason: 'idempotency_key_already_names_the_issue',
          remedy: 'call_again_with_a_new_idempotency_key',
        });
      }
      return recoverSkippedFee(ctx, recoverKey, run.id, input);
    }
    if (replayedIssue !== undefined) return replayedIssue;
    return err('illegal_transition', { runId: run.id, from: run.status, to: 'issued' });
  }

  if (replayedIssue !== undefined) return replayedIssue;

  return underLock(ctx, scopedKey, 'issue_dunning_run', () => issueNow(ctx, run.id, input));
}

/**
 * The issue itself, INSIDE the write transaction (D344, critic round 3 B1). What it decides from (the run, its items, what
 * a person changed on them, the open items, the agreements, the credits, the policy) is read here and nowhere earlier: a
 * change another process made before the lock is what goes out, one made after it meets an issued run. Every refusal is
 * thrown, so it rolls back and is never remembered under the key.
 */
function issueNow(ctx: WorkspaceContext, runId: string, input: IssueDunningRunInput): Result {
  const run = readRun(ctx, runId);
  if (run === undefined) throw new IssueAbort(err('not_found', { runId }));
  if (run.status !== 'proposed') throw new IssueAbort(err('illegal_transition', { runId: run.id, from: run.status, to: 'issued' }));

  // P8 (M15's shape): issuing books money and mints the letter, so it waits for a human unless the
  // workspace dial says otherwise. The capability said the actor MAY; this asks whether a human
  // said so on THIS occasion.
  if (!autoSendEnabled(ctx) && input.confirmed !== true) {
    throw new IssueAbort(err('needs_confirmation', { runId: run.id, reason: 'issue_requires_confirmation' }));
  }

  // The letter's mandatory content starts with the creditor block (A00). Refusing here, before any
  // write, is the P9 CTA the surface renders; issuing letterless would strand the run.
  const ws = ctx.store.db
    .prepare('SELECT creditor_name, creditor_address FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { creditor_name: string | null; creditor_address: string | null } | undefined;
  if (ws === undefined || ws.creditor_name === null || ws.creditor_address === null) {
    throw new IssueAbort(err('needs_creditor_address', { runId: run.id }));
  }

  // NEVER CHASE A PAID INVOICE (US-A15.4) AND NEVER RE-ISSUE A LEVEL (C1), both enforced at the
  // last moment before a letter exists. The proposal is re-checked against A16 as of TODAY (a
  // settled or fee-only item drops, any other is restated) and against the CURRENT escalation
  // state (an item whose level another run has issued in the meantime drops as stale). The
  // interest note is recomputed on the live principal. Today, and so the fee's posting date, is the book's day in its
  // own `time.zone` (D172; the owner's answer after the D254 landing, 08.12.2026).
  const today = dayInZone(workZone(ctx), ctx.clock.now());
  const open = listOpenItems(ctx, { asOf: today });
  if (!open.ok) throw new IssueAbort(open);
  const check = issueCheck(ctx, open.items as OpenItem[], today, run.run_date, run.id);
  const levels = dunningLevelsOf(ctx);
  const interest = interestInputs(ctx, levels);
  const proposed = ctx.store.db
    .prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ?')
    .all(ctx.workspaceId, run.id) as ItemRow[];
  const live: Candidate[] = [];
  const drops: Record<IssueDrop, string[]> = { settled: [], stale: [], too_soon: [], more_time: [], held_back: [], letter_waits: [], letter_taken_back: [] };
  for (const item of proposed) {
    const checked = check(item);
    if ('drop' in checked) {
      drops[checked.drop].push(item.document_id);
      continue;
    }
    const { row, dueDate } = checked;
    const cfg = levels[item.level - 1]!;
    const overdueMinor = askOf(row, 0); // US-A15.34: owed now, not as proposed, so what exceeds the principal is open booked fees
    const principalMinor = principalOf(row);
    // D233 (US-A15.9): restated on the live principal at the run's letter date, from the setting in force
    // at issue; frozen from here on (a later change of the setting never changes this letter).
    const note = noteFor(ctx, interest, cfg, item.document_id, dueDate, run.run_date, principalMinor);
    live.push({
      documentId: item.document_id,
      debtorId: item.debtor_id,
      number: item.number,
      dueDate,
      currency: item.currency,
      overdueMinor,
      principalMinor,
      daysOverdue: checked.daysOverdue,
      level: item.level as 1 | 2 | 3,
      // C6: a level that stopped booking its fee since the proposal demands none either.
      feeMinor: cfg.bookFee && cfg.feeIncomeAccountId !== null ? item.fee_minor : 0,
      // Art. 104 OR: on the live PRINCIPAL, never on a fee (C5).
      interestMinor: note.interestMinor,
      interestFrom: note.interestFrom,
      interestDays: note.interestDays,
      // D233 (US-A15.8): the window of the level in force at issue, frozen on the item.
      deadlineDays: cfg.deadlineDays,
    });
  }
  // US-A15.20: money may have arrived since the proposal, so the credit is looked at again. Under `skip` a customer it
  // now covers leaves the run, as a paid invoice does, and is written down as left out.
  const netCredits = (input.netCredits as DunningNetCredits | undefined) ?? runNetCreditsOf(ctx, run.id);
  const { kept, marks, leftOut } = applyCredits(ctx, netCredits, open.items as OpenItem[], live);
  const left = besideTheRun(ctx, open.items as OpenItem[], run.run_date);
  if (kept.length === 0) {
    const gone: Record<string, unknown> = { ...droppedLists(drops), ...left };
    if (leftOut.length > 0) throw new IssueAbort(err('nothing_to_issue', { runId: run.id, reason: 'credit_covers', leftOut, ...gone }));
    const { droppedSettled: _settled, ...why } = gone;
    throw new IssueAbort(err('nothing_to_issue', {
      runId: run.id,
      reason:
        proposed.length === 0
          ? 'every_proposed_item_is_taken_out'
          : proposed.length > drops.settled.length
            ? 'every_proposed_item_is_settled_already_issued_or_not_yet_due_to_escalate'
            : 'every_proposed_item_is_settled',
      ...why,
    }));
  }

  // The fee books through A02, and postEntry asserts `post` for every caller it does not know. The
  // boundary declared `dun` as the unconditional minimum (the unlock_period shape); the narrower
  // state-dependent gate lives here, BEFORE any write, so a refused actor leaves no half-issued run.
  const attributions: FeeAttribution[] = [];
  for (const c of kept) {
    if (c.feeMinor <= 0) continue;
    const cfg = levels[c.level - 1]!;
    if (!cfg.bookFee || cfg.feeIncomeAccountId === null) continue;
    attributions.push({ documentId: c.documentId, feeMinor: c.feeMinor, accountId: cfg.feeIncomeAccountId });
  }
  const feeTotal = attributions.reduce((n, a) => n + a.feeMinor, 0);
  let feeLines: VatJournalLine[] = [];
  if (feeTotal > 0) {
    const capable = ctx.capabilities.assert('post');
    if (!capable.ok) throw new IssueAbort(capable);
    const debtorAccount = receivableAccount(ctx);
    if ('ok' in debtorAccount) throw new IssueAbort(debtorAccount);
    const built = buildFeeLines(ctx, attributions, debtorAccount.id, today);
    if (!Array.isArray(built)) throw new IssueAbort({ ...built, runId: run.id });
    feeLines = built;
  }

  return issueUnit(ctx, run, kept, { drops, leftOut, answer: { ...left } }, feeLines, feeTotal, today, () => {
    writeCreditMarks(ctx, run.id, 'named', marks);
    writeCreditMarks(ctx, run.id, 'left_out', leftOut);
    if (input.netCredits !== undefined) recordNetCreditsOverride(ctx, run.id, netCredits, input.overrideReason);
  });
}

/** The lines a proposal lost at the issue, by why, as the answer names them. */
function droppedLists(drops: Readonly<Record<IssueDrop, readonly string[]>>): Record<string, unknown> {
  return {
    droppedSettled: drops.settled,
    droppedStale: drops.stale,
    droppedTooSoon: drops.too_soon,
    droppedMoreTime: drops.more_time,
    droppedHeldBack: drops.held_back,
    droppedLetterWaits: drops.letter_waits,
    droppedLetterTakenBack: drops.letter_taken_back,
  };
}

/** A throwable Result: aborts the transaction, so a refusal writes nothing and is never remembered under the key. */
class IssueAbort {
  constructor(public readonly result: Result) {}
}

/** Runs `act` as one idempotent write transaction. What it throws as `IssueAbort` rolls it back and is the answer. */
function underLock(ctx: WorkspaceContext, key: string, verb: string, act: () => Result): Result {
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, act);
  } catch (e) {
    if (e instanceof IssueAbort) return e.result;
    throw e;
  }
}

/** Writes the issue `issueNow` decided, in the same transaction: the fee, the frozen items, the run. */
function issueUnit(
  ctx: WorkspaceContext,
  run: RunRow,
  kept: readonly Candidate[],
  gone: { drops: Readonly<Record<IssueDrop, readonly string[]>>; leftOut: readonly DunningCreditMark[]; answer: Record<string, unknown> },
  feeLines: VatJournalLine[],
  feeTotal: number,
  today: string,
  /** US-A15.20: writes the credit marks, inside the issue's transaction. */
  recordCredits: () => void,
): Result {
  const now = ctx.clock.now();
  let feeEntryId: string | null = null;
  let feeSkippedReason: string | null = null;

  if (feeTotal > 0) {
    const posted = postEventInternalChecked(ctx, 'dunning fee charged', {
      date: today,
      source: DUNNING_SOURCE,
      description: `Mahngebühren Mahnlauf ${run.run_date}`,
      idempotencyKey: `dunning-fee-${run.id}`,
      lines: feeLines,
    }, 'issue_dunning_run_internal');
    if (!posted.ok) {
      if (posted.error === 'period_locked') {
        // §H-PERIOD, the spec's own answer: the fee is skipped and NAMED, the run still issues.
        // `postEntry` runs its period guard BEFORE its idempotency unit, so nothing is memoised
        // under `dunning-fee-<runId>` here and the recovery branch may re-drive the same key.
        feeSkippedReason = 'period_locked';
      } else {
        throw new IssueAbort(posted);
      }
    } else {
      feeEntryId = posted.entryId as string;
    }
  }

  // Freeze: drop the settled, the stale and the not-yet-due-to-escalate (K-60), restate the
  // amounts (lower or higher) and the note figures. A too-soon drop is not lost: the document re-proposes at
  // its next level once the interval has passed, from A16's live open item.
  const del = ctx.store.db.prepare(
    'DELETE FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND document_id = ?',
  );
  for (const documentId of [...Object.values(gone.drops).flat(), ...gone.leftOut.flatMap((m) => m.documentIds)]) {
    del.run(ctx.workspaceId, run.id, documentId);
  }
  const update = ctx.store.db.prepare(
    `UPDATE dunning_item
        SET overdue_minor = ?, principal_minor = ?, interest_minor = ?, fee_minor = ?,
            fee_booked = ?, demanded_fee_minor = ?, deadline_days = ?, interest_from = ?,
            interest_days = ?, party_snapshot = ?, reminder_account = ?, due_date = ?, days_overdue = ?
      WHERE workspace_id = ? AND run_id = ? AND document_id = ?`,
  );
  // D233 (US-A15.7, decision 2): one party snapshot per debtor, taken once here, in the same transaction
  // as the figures, and written on every item of the debtor's group. A throw rolls the whole issue back.
  const snapshots = new Map<string, string | null>();
  // D251: the company IBAN each debtor's letter froze (the snapshot's, else today's profile IBAN, the one the
  // renderer reads for a debtor with no snapshot), the start of the account a legacy item freezes.
  const profileIbans = new Map<string, string | null>();
  for (const c of kept) {
    if (!snapshots.has(c.debtorId)) {
      const snap = partySnapshotNow(ctx, c.debtorId);
      snapshots.set(c.debtorId, snap === null ? null : JSON.stringify(snap));
      profileIbans.set(c.debtorId, snap === null ? workspaceCreditorIban(ctx) : snap.creditorIban);
    }
  }
  for (const c of kept) {
    // `fee_booked` marks the items whose fee the run's entry actually carries: it is A16's
    // attribution key. A period-locked fee KEEPS its `fee_minor` with `fee_booked = 0` (C8): the
    // claim is deferred, not destroyed, and the recovery branch books it once the period allows.
    //
    // `demanded_fee_minor` is D73's SNAPSHOT: the fee this letter actually asks for, frozen HERE
    // and never touched again. It equals the fee exactly when the fee booked at issue (C6: the
    // letter demands exactly what books), and stays 0 for a deferred fee even after the recovery
    // books it later, because the recovery must never rewrite a letter (least of all a mailed
    // one): the recovered fee's demand arrives one escalation later, through A16's open item.
    const booked = feeSkippedReason === null && feeEntryId !== null && c.feeMinor > 0;
    update.run(
      c.overdueMinor,
      c.principalMinor,
      c.interestMinor,
      c.feeMinor,
      booked ? 1 : 0,
      booked ? c.feeMinor : 0,
      c.deadlineDays,
      c.interestFrom,
      c.interestDays,
      snapshots.get(c.debtorId) ?? null,
      // D251 (decisions 2 and 3): the account and the mode this item's reminder is issued under, where D251
      // decides it, resolved here in the issue transaction; only a D174 re-issue resolves it again.
      reminderAccountAtIssue(ctx, c, profileIbans.get(c.debtorId) ?? null, run.run_date),
      // D344 (US-A16.22): the proposal's own, unless the customer was given more time since.
      c.dueDate,
      c.daysOverdue,
      ctx.workspaceId,
      run.id,
      c.documentId,
    );
  }
  ctx.store.db
    .prepare(
      `UPDATE dunning_run SET status = 'issued', issued_at = ?, fee_entry_id = ?, fee_skipped_reason = ?
        WHERE workspace_id = ? AND id = ?`,
    )
    .run(now, feeEntryId, feeSkippedReason, ctx.workspaceId, run.id);
  // G05: freeze the workspace's default dunning template (id + content snapshot) in the same
  // transaction the figures freeze in. Write-once, no-op without a default, never on a read.
  freezeRenderedTemplate(ctx, { documentKind: 'dunning_run', dunningRunId: run.id });
  // S1a: the items whose letter asks for today's account are on the audit trail from issue (minor 4a).
  recordCurrentAccountUse(
    ctx,
    run,
    ctx.store.db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ?').all(ctx.workspaceId, run.id) as ItemRow[],
  );

  recordCredits();

  const row = readRun(ctx, run.id) as RunRow;
  return ok({
    ...runView(ctx, row),
    ...droppedLists(gone.drops),
    ...gone.answer,
    ...(gone.leftOut.length > 0 ? { droppedCredit: gone.leftOut.flatMap((m) => m.documentIds) } : {}),
  });
}

/** The company profile's IBAN now (a debtor with no party snapshot: the renderer reads the same column). */
function workspaceCreditorIban(ctx: WorkspaceContext): string | null {
  const ws = ctx.store.db.prepare('SELECT creditor_iban FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { creditor_iban: string | null }
    | undefined;
  return ws?.creditor_iban ?? null;
}

/** The booking of a run's skipped fees, as `recoverSkippedFee` posts it and as the period check judges it. */
function skippedFeeLines(ctx: WorkspaceContext, run: RunRow, today: string): VatJournalLine[] | Result {
  const items = ctx.store.db
    .prepare(
      `SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND fee_minor > 0 AND fee_booked = 0 AND taken_back_on IS NULL`,
    )
    .all(ctx.workspaceId, run.id) as ItemRow[];
  const levels = dunningLevelsOf(ctx);
  const attributions: FeeAttribution[] = [];
  for (const item of items) {
    const cfg = levels[item.level - 1]!;
    if (cfg.feeIncomeAccountId === null) {
      // The account was unconfigured between skip and recovery: fixable, named, never memoised.
      return err('needs_fee_income_account', { runId: run.id, level: item.level });
    }
    attributions.push({ documentId: item.document_id, feeMinor: item.fee_minor, accountId: cfg.feeIncomeAccountId });
  }
  const debtorAccount = receivableAccount(ctx);
  if ('ok' in debtorAccount) return debtorAccount;
  const built = buildFeeLines(ctx, attributions, debtorAccount.id, today);
  return Array.isArray(built) ? built : { ...built, runId: run.id };
}

/**
 * C8's recovery: book a Mahngebühr that a period lock skipped at issue, once the period allows.
 *
 * Reached through `issue_dunning_run` itself (the operator's mental model is "issue it properly
 * now", and a ninth verb for one repair would be surface without a story). The run's items keep
 * their frozen `fee_minor` with `fee_booked = 0`, so the claim is on the record; this books it,
 * flips `fee_booked`, and clears `fee_skipped_reason`. WHAT IT NEVER TOUCHES IS THE LETTER (D73,
 * owner-decided 31.07.2026): `demanded_fee_minor` stays 0, so `get_dunning_pdf` keeps rendering
 * the bytes as issued and mailed, and the recovered fee's demand arrives one escalation later,
 * through A16's open item and the NEXT letter (or ordinary collection on the OP-Liste). Recovery
 * is therefore legal on a SENT run too: it changes the ledger, not the evidence.
 *
 * The entry is dated TODAY (the day it actually books), and the posting key is the run's own
 * deterministic `dunning-fee-<runId>`: the skipped attempt memoised nothing (the period guard runs
 * before postEntry's idempotency unit), so a crash between this booking and the bookkeeping
 * replays the entry rather than double-posting it. The run and its fees are read again under the write
 * lock (D344, critic round 3): another process may have recovered the fee, or taken a letter back whose
 * fee must then not be booked.
 *
 * `scopedKey` is the caller's key in the RECOVERY namespace, and the namespace is why a replay
 * still finds this answer at all. A successful recovery clears `fee_skipped_reason` in the same
 * transaction, so the state that routed the original call is gone by the time the same key comes
 * back: `issueDunningRun` therefore consults the recovery memo unconditionally, before it decides
 * anything from the run's current status.
 */
function recoverSkippedFee(
  ctx: WorkspaceContext,
  scopedKey: string,
  runId: string,
  input: IssueDunningRunInput,
): Result {
  // P8: booking money waits for a human, exactly as the original issue did.
  if (!autoSendEnabled(ctx) && input.confirmed !== true) {
    return err('needs_confirmation', { runId, reason: 'issue_requires_confirmation' });
  }
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  return underLock(ctx, scopedKey, 'issue_dunning_run', () => {
    const run = readRun(ctx, runId);
    if (run === undefined) throw new IssueAbort(err('not_found', { runId }));
    if (run.fee_skipped_reason !== 'period_locked') throw new IssueAbort(err('illegal_transition', { runId, from: run.status, to: 'issued' }));
    // The recovered fee posts on the book's day in its own `time.zone` (D172; owner, 08.12.2026), the day the period
    // check of the ambiguous replay in `issueDunningRun` reads too.
    const today = dayInZone(workZone(ctx), ctx.clock.now());
    const built = skippedFeeLines(ctx, run, today);
    if (!Array.isArray(built)) throw new IssueAbort(built);
    const posted = postEventInternalChecked(ctx, 'dunning fee recovered', {
      date: today,
      source: DUNNING_SOURCE,
      description: `Mahngebühren Mahnlauf ${run.run_date} (nachgebucht)`,
      idempotencyKey: `dunning-fee-${run.id}`,
      lines: built,
    }, 'issue_dunning_run_internal');
    // Still locked, or any other rejection: abort the unit so nothing is memoised and a later
    // retry can succeed. `period_locked` rides through as itself, the honest answer.
    if (!posted.ok) throw new IssueAbort(posted);
    ctx.store.db
      .prepare(
        `UPDATE dunning_item SET fee_booked = 1
          WHERE workspace_id = ? AND run_id = ? AND fee_minor > 0 AND fee_booked = 0 AND taken_back_on IS NULL`,
      )
      .run(ctx.workspaceId, run.id);
    ctx.store.db
      .prepare(
        `UPDATE dunning_run SET fee_entry_id = ?, fee_skipped_reason = NULL
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(posted.entryId as string, ctx.workspaceId, run.id);
    const row = readRun(ctx, run.id) as RunRow;
    return ok({ ...runView(ctx, row), feeRecovered: true, ...(input.netCredits !== undefined ? { netCreditsApplied: false } : {}) });
  });
}

// --- the fee's undo (D169: the owned A02 correction of a run's Mahngebühr) -------------------------

export interface DunningFeeReverseInput {
  runId?: string;
  reason?: string;
  /** D174: a per-call override of `dunning.refreeze` for this run only (audited; D204: no reason needed). */
  refreeze?: unknown;
  /** D174: a per-call override of `dunning.letter_date` for this run only (audited; D204: no reason needed). */
  letterDate?: unknown;
  /** D174: the optional reason for an override (D204), written into the mirror's text when given. */
  overrideReason?: unknown;
  idempotencyKey?: string;
}

/** Thrown inside the fee reverse's transaction to roll it back and answer `result` instead. */
class FeeReverseAbort {
  constructor(public readonly result: Result) {}
}

/**
 * Reverse an issued run's Mahngebühr: post the faithful A02 mirror of the run's ONE aggregate fee
 * entry (D169, 14.10.2026, the D141.3 follow-up; owner decision: an undo verb for every row-backed
 * source that lacked one).
 *
 * RUN-LEVEL, because the data model is: issue books ONE entry per run (`fee_entry_id`, lines grouped
 * by account and VAT code across every debtor, D69), and A02 reverses whole entries. A per-debtor
 * waiver would need a partial correcting posting, which no sibling does; it is deferred (D169).
 *
 * WHAT IT TOUCHES: the ledger only. The run stays `issued`/`sent` and every item, level and frozen
 * demand stands (D73: the letters exist, so the escalation history they record is not rewritten).
 * The reversal is derived from the ledger (`feeReversalOf`), never a stored flag, the schema's own
 * rule that the fee's money effect lives in the ledger. Its consequences ride the readers that
 * already exist: A16 drops the fee from the mirror's date (the live-fee predicate), so the next
 * escalation letter no longer claims it, and an unsent letter that demanded it is RE-FROZEN without
 * the fee in this same transaction (D174, amending D73 for unsent letters only), so send mails it. The reason rides the mirror's text; the act is on the audit trail.
 *
 * ACCEPTED: a run `issued` or `sent` with a fee entry that stands and that no live payment settled.
 * REFUSALS, each a pre-check that writes nothing:
 *  - `proposed` -> `invalid_transition` (nothing is booked yet: `discard_dunning_run`);
 *  - no fee entry -> `no_fee_booked` (none configured, or deferred by a period lock: `feeSkippedReason`);
 *  - an odd chain of posted mirrors -> `already_reversed` naming the mirror (idempotent on ROWS under
 *    a new key, and the answer for a book whose raw Storno predates D169: there is no run state to
 *    move, so the existing mirror IS the reversal and nothing is posted);
 *  - any live payment allocation on one of the run's fee items -> `fee_settled` naming the payments:
 *    the debtor paid (or it was written off), so reversing the booking alone would leave 1100 in
 *    credit beside the payment. `reverse_payment` first, never silently;
 *  - a locked period on the reversal date -> `period_locked` (D204: a blank reason is absent, never a refusal).
 * THE DATE is today, the book's day in its `time.zone` (OR 957a: correct in the open period, `reverse_entry`'s convention); the D69 VAT
 * trace rides the mirror, so the Umsatzsteuer comes back on the Ziffer it was declared on, and a
 * VAT-filed period is never touched. An EVEN, non-empty chain (a book whose raw Storno was itself
 * reversed raw) means the fee stands again: A02 reverses an entry once, so the mirror is posted
 * against the chain's last link (it carries the fee's direction; its owner walk ends at the run).
 */
export function reverseDunningFee(
  ctx: WorkspaceContext,
  input: DunningFeeReverseInput,
  /** D344 (US-A16.22): every letter that carries the fee is being taken back, so no letter is left to re-freeze without it. */
  forTakeBack = false,
): Result {
  const capable = ctx.capabilities.assert('dun');
  if (!capable.ok) return capable;
  const posting = ctx.capabilities.assert('post');
  if (!posting.ok) return posting;
  const guard = requireString(input.runId, 'runId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  const runId = input.runId as string;
  // D174: the per-call override is validated before anything is read or written.
  const overrideBad = validateRefreezeOverride(input);
  if (overrideBad) return overrideBad;
  const refreezeOverride = input.refreeze as DunningRefreezeMode | undefined;
  const letterDateOverride = input.letterDate as DunningLetterDate | undefined;
  const overridden = refreezeOverride !== undefined || letterDateOverride !== undefined;
  const overrideReason =
    overridden && typeof input.overrideReason === 'string' && input.overrideReason.trim().length > 0 ? input.overrideReason.trim() : null;

  const scopedKey = JSON.stringify(['dunning_fee_reverse', runId, input.idempotencyKey as string]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'dunning_fee_reverse');
  if (replayed !== undefined) return replayed;

  // Every check below runs under the write lock: a payment of the fee, another reversal or a letter sent by another process
  // before it is seen here, one after it meets the reversed fee.
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'dunning_fee_reverse', () => {
      const run = readRun(ctx, runId);
      if (run === undefined) throw new FeeReverseAbort(err('not_found', { runId }));
      if (run.status === 'proposed') {
        throw new FeeReverseAbort(err('invalid_transition', {
          runId,
          from: run.status,
          hint: 'a proposed run booked nothing: discard it with discard_dunning_run',
        }));
      }
      if (run.fee_entry_id === null) {
        throw new FeeReverseAbort(err('no_fee_booked', { runId, feeSkippedReason: run.fee_skipped_reason }));
      }
      const feeEntryId = run.fee_entry_id;
      const chain = feePostingChain(ctx, feeEntryId);
      if (chain.links % 2 === 1) {
        throw new FeeReverseAbort(err('already_reversed', { runId, feeEntryId, reversalEntryId: chain.last }));
      }
      const settledBy = feePaymentsOf(ctx, run.id);
      if (settledBy.length > 0) {
        throw new FeeReverseAbort(err('fee_settled', {
          runId,
          paymentIds: settledBy,
          hint: 'the fee was already paid or written off: reverse that payment first (reverse_payment), then reverse the fee',
        }));
      }

      // The mirror posts on the book's day in its own `time.zone` (D172; owner, 08.12.2026), as the issue booked the fee.
      const date = dayInZone(workZone(ctx), ctx.clock.now());
      // §H-PERIOD: checked before anything is written, a structured refusal with the run untouched.
      const periodOpen = ctx.periods.assertOpen(date);
      if (!periodOpen.ok) throw new FeeReverseAbort(periodOpen);

      const lettersSent = (ctx.store.db
        .prepare('SELECT COUNT(DISTINCT debtor_id) AS n FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND sent_at IS NOT NULL')
        .get(ctx.workspaceId, run.id) as { n: number }).n;

      // D174: the settings are read INSIDE the transaction, after the replay (a replay answers the
      // stored result whatever the setting says now); a per-call override wins for this run only.
      const refreeze = refreezeOverride ?? dunningRefreezeOf(ctx);
      const letterDate = letterDateOverride ?? dunningLetterDateOf(ctx);
      // D204: the reasons are optional; the override itself is always named (what differed, and how).
      const head = forTakeBack
        ? `Storno Mahngebühren Mahnlauf ${run.run_date}: Brief vor dem Versand zurückgenommen, mehr Zeit gegeben`
        : reason === null ? `Storno Mahngebühren Mahnlauf ${run.run_date}` : `Storno Mahngebühren Mahnlauf ${run.run_date}: ${reason}`;
      const description = !overridden
        ? head
        : `${head} (abweichend: offene Briefe ${refreeze === 'hold' ? 'zurückgehalten' : 'ohne Gebühr neu ausgestellt'}, Briefdatum ${letterDate === 'today' ? 'Tag der Neuausstellung' : 'Datum des Mahnlaufs'}${overrideReason === null ? '' : `; Grund: ${overrideReason}`})`;
      const reversed = reverseOwnedEntry(
        ctx,
        {
          entryId: chain.last,
          date,
          description,
          // One mirror per run and link, whatever key the caller used: the identity is the run's fee.
          idempotencyKey: verbFeeMirrorKey(run.id, chain.last),
        },
        DUNNING_FEE_REVERSAL_OWNER,
      );
      if (!reversed.ok) throw new FeeReverseAbort(reversed);
      ctx.audit.record({ entityKind: 'dunning_run', entityId: run.id, action: 'fee_reverse', actor: ctx.actor, at: ctx.clock.now() });
      // D174: in the SAME transaction, every letter not yet sent is re-frozen without the fee, so the
      // reversal and the letters that no longer demand it land together or not at all.
      // D174: the override is its own audit row (what differed stands in the mirror's description).
      if (overridden) {
        ctx.audit.record({ entityKind: 'dunning_run', entityId: run.id, action: 'refreeze_override', actor: ctx.actor, at: ctx.clock.now() });
      }
      const reissued = forTakeBack ? [] : refreezeUnsentWithoutFee(ctx, run.id, { refreeze, letterDate });
      return ok({
        runId: run.id,
        feeEntryId,
        reversalEntryId: reversed.reversalId,
        reason,
        // The letters that already went out stand (they cannot be unsent); the count says so.
        lettersSent,
        // D174: the unsent letters' items re-issued without the fee (now sendable).
        lettersReissuedItemIds: reissued,
        // D174: the rules that applied to the unsent letters, and whether this call overrode them.
        refreeze,
        letterDate,
        ...(overridden ? { overridden: true, overrideReason } : {}),
        run: runView(ctx, readRun(ctx, run.id) as RunRow),
      });
    });
  } catch (e) {
    if (e instanceof FeeReverseAbort) return e.result;
    throw e;
  }
}

/**
 * D174 (amends D73 for UNSENT letters only, owner decision Q1 15.10.2026): once a run's fee is
 * reversed, every letter that has not left is RE-FROZEN without the fee, so it is honest to send.
 *
 * THE FREEZE IS A PURE ROW SNAPSHOT: the PDF, its figures and each invoice's QR amount are rendered
 * on demand from `dunning_item` (`overdue_minor + demanded_fee_minor`; the QRR/SCOR reference comes
 * from the invoice number and does not move). So the re-freeze is ONE column: `demanded_fee_minor`
 * drops to 0. Every other frozen figure (principal, open amount, Verzugszins note, level, days,
 * due date) stays exactly as issued: only the fee line leaves the letter, never a recomputation.
 *
 * WHICH LETTERS: a letter is one debtor's group of items. A group is re-frozen only when NOTHING of it
 * has left: no item carries `sent_at`, and none is `dispatching` (a transport whose outcome is unknown
 * counts as sent, the A11 m-1 discipline). A sent or possibly-sent letter stays byte-identical (D73).
 *
 * HISTORY, append-only and without a schema change: each re-frozen item writes one hash-chained audit
 * row (`dunning_item` / `refreeze_without_fee`). The superseded demand stays reconstructible from the
 * row itself: a letter demanded a fee only when it booked at issue, and then `demanded_fee_minor`
 * equalled `fee_minor`, which nothing here touches. The audit row is also what the run view reads to
 * say the letter was re-issued without the fee.
 *
 * A RE-ISSUED LETTER IS A NEW LETTER (D233, D251): it re-takes the party snapshot and, under each item's
 * stored rule and mode, re-resolves the account the item froze (`reissueReminderAccounts`), on the date the
 * re-issued letter prints. Those are the only other columns written, on a wholly unsent group only.
 *
 * IDEMPOTENT ON ROWS: the UPDATE matches only `demanded_fee_minor > 0`, so a second call finds nothing
 * and writes nothing (no audit row, no snapshot, no account either). §H-TENANT on every statement. Called inside
 * `reverseDunningFee`'s transaction (atomic with the mirror) and, for a book whose fee was reversed by
 * a raw Storno before D169, lazily by `sendDunningRun` before it decides what may leave.
 */
export function refreezeUnsentWithoutFee(
  ctx: WorkspaceContext,
  runId: string,
  rules: { refreeze?: DunningRefreezeMode; letterDate?: DunningLetterDate } = {},
): string[] {
  // D174: `hold` (the setting or a per-call override) is D169's behaviour: nothing is re-frozen and
  // send keeps holding the letter as `fee_reversed`.
  const refreeze = rules.refreeze ?? dunningRefreezeOf(ctx);
  if (refreeze === 'hold') return [];
  // D174 Q9: the re-issue date is fixed HERE, by which audit action records the re-freeze.
  const action =
    (rules.letterDate ?? dunningLetterDateOf(ctx)) === 'today' ? REFREEZE_WITHOUT_FEE_REDATED_ACTION : REFREEZE_WITHOUT_FEE_ACTION;
  const candidates = ctx.store.db
    .prepare(
      `SELECT i.id, i.debtor_id AS debtorId FROM dunning_item i
        WHERE i.workspace_id = ? AND i.run_id = ? AND i.demanded_fee_minor > 0 AND i.sent_at IS NULL AND i.taken_back_on IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM dunning_item g
             WHERE g.workspace_id = i.workspace_id AND g.run_id = i.run_id AND g.debtor_id = i.debtor_id
               AND (g.sent_at IS NOT NULL OR g.send_error = 'dispatching'))
        ORDER BY i.debtor_id, i.id`,
    )
    .all(ctx.workspaceId, runId) as { id: string; debtorId: string }[];
  const update = ctx.store.db.prepare(
    `UPDATE dunning_item SET demanded_fee_minor = 0
      WHERE workspace_id = ? AND id = ? AND demanded_fee_minor > 0 AND sent_at IS NULL`,
  );
  const done: string[] = [];
  const reissuedDebtors = new Set<string>();
  for (const c of candidates) {
    if (update.run(ctx.workspaceId, c.id).changes === 0) continue;
    ctx.audit.record({ entityKind: 'dunning_item', entityId: c.id, action, actor: ctx.actor, at: ctx.clock.now() });
    done.push(c.id);
    reissuedDebtors.add(c.debtorId);
  }
  // D233 (US-A15.7, boundary): a re-issued letter is a new letter, so it freezes the party blocks as they
  // stand now, on every item of the debtor's group (the group is wholly unsent, checked above). A book
  // with no creditor block any more keeps the snapshot it had.
  const setSnapshot = ctx.store.db.prepare(
    'UPDATE dunning_item SET party_snapshot = ? WHERE workspace_id = ? AND run_id = ? AND debtor_id = ? AND sent_at IS NULL',
  );
  // D251 x D174 (owner, 26.11.2026): and the account each item froze (`dunning_item.reminder_account`) is resolved
  // again under the rule and mode it was issued with, from that new snapshot, on the date the re-issued letter
  // prints (fixed above by the audit action), so the letter and its own row name one account. Same transaction; an
  // item with no stored value keeps its path.
  const run = reissuedDebtors.size === 0 ? undefined : readRun(ctx, runId);
  for (const debtorId of reissuedDebtors) {
    const snap = partySnapshotNow(ctx, debtorId);
    if (snap !== null) setSnapshot.run(JSON.stringify(snap), ctx.workspaceId, runId, debtorId);
    if (run !== undefined) reissueReminderAccounts(ctx, run, debtorId);
  }
  return done;
}

/** Thrown inside the claim of a letter when an agreement was recorded since the hold was asked: nothing is claimed. */
class HoldMoved extends Error {}

export interface SendDunningRunInput {
  runId?: string;
  confirmed?: boolean;
  idempotencyKey?: string;
}

/**
 * Send an issued run's letters by email, one per debtor (US-A15.3's second half).
 *
 * The transport is the ONE irreversible act here, so it follows A11's m-1 discipline per debtor
 * group: a committed `dispatching` marker before the call, `sent_at` committed after it, and an
 * `{ok:false}` transport clears the marker (nothing left the building). A group whose marker
 * survives a crash reads as UNKNOWN: it is skipped by every retry and reported, and the honest
 * manual path is the downloadable PDF, never a gamble on a duplicate letter.
 *
 * The COMPLETED result is memoised under the idempotency key only when the run is fully sent:
 * memoising a partial failure would make the retry replay the failure instead of retrying it.
 */
export function sendDunningRun(ctx: WorkspaceContext, input: SendDunningRunInput): Result {
  const guard = requireString(input.runId, 'runId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const scopedKey = JSON.stringify([input.runId, key]);

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'send_dunning_run');
  if (replayed !== undefined) return replayed;

  const run = readRun(ctx, input.runId as string);
  if (run === undefined) return err('not_found', { runId: input.runId });
  if (run.status === 'proposed') {
    return err('illegal_transition', { runId: run.id, from: run.status, to: 'sent' });
  }
  if (run.status === 'sent') {
    // Re-asserting a fully sent run transmits nothing and reports the settled state (§H-IDEMPOTENT
    // in spirit even under a fresh key).
    return ok({ ...runView(ctx, run), transmitted: 0, alreadySent: true });
  }

  // P8: outbound is draft-by-default, for a human's click and for a rule's firing alike.
  if (!autoSendEnabled(ctx) && input.confirmed !== true) {
    return err('needs_confirmation', { runId: run.id, reason: 'outbound_send_requires_confirmation' });
  }

  // D344 (US-A16.22): the letters held for more time are taken back by this call, never mailed. When nothing else is left
  // to mail, no mail account is needed for it (a company that posts its letters by hand).
  const lettersOf = (items: readonly ItemRow[]): Map<string, ItemRow[]> => {
    const byDebtor = new Map<string, ItemRow[]>();
    for (const item of items) byDebtor.set(item.debtor_id, [...(byDebtor.get(item.debtor_id) ?? []), item]);
    return byDebtor;
  };
  const readItems = (): ItemRow[] =>
    ctx.store.db.prepare('SELECT * FROM dunning_item WHERE workspace_id = ? AND run_id = ? ORDER BY debtor_id').all(ctx.workspaceId, run.id) as ItemRow[];
  const letters = lettersOf(readItems());
  const heldNow = lettersHeldForMoreTime(letters, dunningRunChangesSinceIssue(ctx, run, dayInZone(workZone(ctx), ctx.clock.now())));
  const toMail = [...letters].filter(([debtorId, lines]) => !heldNow.has(debtorId) && lines.some((i) => i.sent_at === null && i.taken_back_on === null));

  // M-2: every guard before the first transport call.
  const relay = ctx.emailRelay;
  const nothingToMail = toMail.length === 0 && [...letters.values()].some((lines) => lines.some((i) => i.taken_back_on !== null || heldNow.has(i.debtor_id)));
  const configured = configuredRelayMode(ctx);
  const noTransport = configured === null ? 'needs_email_config' : 'needs_email_transport';
  if (relay === undefined && !nothingToMail) {
    // G05 §10: the run-level degradation is one log row (no per-recipient fan-out happened, so
    // there is no recipient to log), with the verb's own P9 reason. Log-only: refusal unchanged.
    recordDispatch(ctx, {
      documentKind: 'dunning_run',
      dunningRunId: run.id,
      channel: 'smtp',
      locale: 'de-CH',
      subjectResolved: '',
      bodyResolved: '',
      defaulted: true,
      outcome: 'degraded',
      degradeReason: noTransport,
    });
    // D344: a held letter needs no mail account to go back. A company that posts its letters must not be stuck with it
    // because other letters of the run are not marked as posted: those are named and stay as they are.
    if (heldNow.size === 0) {
      return configured === null
        ? err('needs_email_config', { runId: run.id, transmitted: 0 })
        : err('needs_email_transport', {
            runId: run.id,
            transmitted: 0,
            configured,
            reason: 'workspace.email_relay names a relay but no transport is wired into the context',
          });
    }
  }

  // NEVER CHASE A PAID INVOICE (US-A15.4), enforced at the TRUE last moment. Issue re-checked
  // settlement at the last write before a letter EXISTED; the transport call below is the last
  // moment before a letter LEAVES, and a payment recorded between issue and send (backdated
  // included) must stop it here. The check reads the same A16 derivation propose and issue read,
  // never a fork. D73 stands untouched: the run row, the frozen `dunning_item` rows and the
  // reprint stay exactly as issued (the letter is evidence); what a settled invoice loses is the
  // TRANSPORT, not the record.
  // K-31/K-32: the ONE settlement re-validation, shared with the read model (the manual/download
  // path), broadened from "fully settled" to "changed since issue" and named by distinct cause. It
  // reads A16's own derivation. D73 is untouched: a changed letter loses its transport, not its row.
  // D174: a fee reversed by a raw Storno before D169 never ran the in-transaction re-freeze, so its
  // unsent letters are re-frozen here, before anything decides what may leave. Its own transaction,
  // and not the send's act (no approval is marked by it); a no-op once done, and for every run whose
  // fee stands.
  // D174 critic r1: ONLY a legacy raw Storno. A reversal by `dunning_fee_reverse` (its `fee_reverse`
  // audit row) already applied the run's re-freeze choice (the setting or a per-run override) in its
  // own transaction; re-deciding here from the CURRENT setting would re-freeze and mail a letter the
  // reversal chose to hold.
  if (feeReversalOf(ctx, run) !== null && !reversedByVerb(ctx, run.id)) {
    ctx.store.withoutCommitMark(() => ctx.store.tx(() => refreezeUnsentWithoutFee(ctx, run.id)));
  }
  // D254 (the owner's answer of 28.11.2026): as of the book's calendar day in its own `time.zone` (D172), the day a
  // posting of the same letter is checked on, never the UTC day: under Europe/Zurich a payment dated the new local day
  // holds a letter sent just after local midnight.
  let mark = holdMark(ctx);
  let changes = dunningRunChangesSinceIssue(ctx, run, dayInZone(workZone(ctx), ctx.clock.now()));

  // D344 (US-A16.22): the letters that wait because their customer has more time are taken back first, in one
  // transaction with the reversal of their fee. The letters AND what holds them are read again under the write lock
  // (critic round 3 S3): an agreement withdrawn, or a payment made, by another process meanwhile takes nothing back.
  const back: TakeBackResult =
    heldNow.size === 0
      ? { takenBack: [], stillHeld: [] }
      : ctx.store.tx(() => {
          const current = readItems();
          const asIssued = readRun(ctx, run.id) as RunRow;
          mark = holdMark(ctx);
          changes = dunningRunChangesSinceIssue(ctx, asIssued, dayInZone(workZone(ctx), ctx.clock.now()));
          const held = lettersHeldForMoreTime(lettersOf(current), changes);
          return takeBackLetters(ctx, asIssued, current, held, () =>
            ctx.store.innerWrite('send_dunning_run', () => reverseDunningFee(ctx, { runId: run.id, idempotencyKey: JSON.stringify(['letter_taken_back', key]) }, true)),
          );
        });
  const heldBecause = new Map(back.stillHeld.map((h) => [h.debtorId, h.reason]));
  const byDebtor = lettersOf(readItems());

  // US-A11.24: the words `dispatch_preview` shows for this debtor (the run holds it, so there is one message).
  const mailOf = (debtorId: string): MailText => mailTextOf(ctx, { documentKind: 'dunning_run', runId: run.id, contactId: debtorId })!;
  const outcomes: {
    debtorId: string;
    outcome: string;
    detail?: string;
    settledDocumentIds?: string[];
    changedItems?: { documentId: string; reason: DunningItemChange }[];
  }[] = [];
  const skippedSettled: string[] = [];
  let transmitted = 0;

  // A letter that names an invoice CHANGED since issue asserts, under that invoice's own number
  // and QRR reference, a demand that is no longer true: a paid, partially paid, cancelled or
  // credited invoice presented as unpaid. The PDF froze at issue (D73), so it cannot shed one
  // item: the WHOLE letter is skipped, counted and named by its distinct cause (K-31 f2), and the
  // frozen rows stay untouched. A still-open co-item's residual arrives through the next
  // escalation letter (its level was issued, so the machine already owes it one), or by a human
  // mailing the downloadable PDF with eyes open, now that the surface warns which invoice changed.
  const skippedAsChanged = (debtorId: string, group: readonly ItemRow[]): boolean => {
    const changedItems = group
      .filter((i) => changes.has(i.document_id))
      .map((i) => ({ documentId: i.document_id, reason: changes.get(i.document_id) as DunningItemChange }));
    if (changedItems.length === 0) return false;
    const settledDocumentIds = changedItems.map((c) => c.documentId);
    const primaryReason = changedItems[0]!.reason;
    skippedSettled.push(...settledDocumentIds);
    // G05 §10: the letter that could not leave is a degraded log row, same as no_email. The
    // degrade reason is the distinct cause (K-31 f2), never a blanket 'settled_since_issue'.
    recordDispatch(ctx, {
      documentKind: 'dunning_run',
      dunningRunId: run.id,
      contactId: debtorId,
      channel: 'smtp',
      ...loggedMail(mailOf(debtorId)),
      outcome: 'degraded',
      degradeReason: primaryReason,
    });
    const detail = heldBecause.get(debtorId);
    outcomes.push({ debtorId, outcome: detail === undefined ? primaryReason : 'more_time', ...(detail === undefined ? {} : { detail }), settledDocumentIds, changedItems });
    return true;
  };
  // D344 (US-A16.22): somebody may agree on more time while the letters before this one are being mailed, so the hold is
  // asked again right before each letter, and once more in the transaction that claims it.
  const heldMeanwhile = (debtorId: string, group: readonly ItemRow[]): boolean => {
    if (holdMark(ctx) === mark) return false;
    mark = holdMark(ctx);
    changes = dunningRunChangesSinceIssue(ctx, run, dayInZone(workZone(ctx), ctx.clock.now()));
    return stopsHere(debtorId, group);
  };
  const stopsHere = (debtorId: string, group: readonly ItemRow[]): boolean => {
    if (!heldBecause.has(debtorId) && group.some((i) => changes.get(i.document_id) === 'more_time')) {
      heldBecause.set(debtorId, 'agreed_while_sending');
      back.stillHeld.push({ debtorId, documentIds: group.map((i) => i.document_id), reason: 'agreed_while_sending' });
    }
    return skippedAsChanged(debtorId, group);
  };

  for (const [debtorId, group] of byDebtor) {
    if (group.every((i) => i.sent_at !== null)) {
      outcomes.push({ debtorId, outcome: 'already_sent' });
      continue;
    }
    if (group.some((i) => i.taken_back_on !== null)) {
      outcomes.push({ debtorId, outcome: 'taken_back' });
      continue;
    }
    if (group.some((i) => i.sent_at === null && i.send_error === 'dispatching')) {
      // A prior attempt reached the transport and its outcome is unknown: never a second call.
      outcomes.push({ debtorId, outcome: 'send_outcome_unknown' });
      continue;
    }
    if (heldMeanwhile(debtorId, group) || stopsHere(debtorId, group)) continue;
    if (relay === undefined) {
      // This call took letters back, or a letter was freed since the guard: the others wait for a transport as they are.
      outcomes.push({ debtorId, outcome: noTransport });
      continue;
    }
    const mail = mailOf(debtorId);
    // The LIVE contact email, never the snapshot's `debtorEmail` (that is the record of the address at issue):
    // a corrected address reaches the debtor, and an erased debtor has none (minor 4b).
    const contact = ctx.store.db
      .prepare('SELECT email FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, debtorId) as { email: string | null } | undefined;
    const email = contact?.email ?? null;
    if (email === null || email.length === 0) {
      // G05 §10: the debtor whose letter could not leave is a degraded log row (one row per
      // recipient, spec §10.2), in the same write as the outcome it logs. The downloadable PDF stays
      // the honest manual path, unchanged.
      markGroup(ctx, run.id, debtorId, { error: 'no_email' }, () => recordDispatch(ctx, {
        documentKind: 'dunning_run',
        dunningRunId: run.id,
        contactId: debtorId,
        channel: 'smtp',
        ...loggedMail(mail),
        outcome: 'degraded',
        degradeReason: 'no_email',
      }));
      outcomes.push({ debtorId, outcome: 'no_email' });
      continue;
    }
    // S1a (minor 4a): the act that mails the letter records today's account, the render below only reads.
    recordCurrentAccountUse(ctx, run, group);
    const pdf = renderDunningPdf(ctx, { runId: run.id, debtorId });
    if (!pdf.ok) {
      markGroup(ctx, run.id, debtorId, { error: `render_failed:${String(pdf.error)}` }, () => recordDispatch(ctx, {
        documentKind: 'dunning_run',
        dunningRunId: run.id,
        contactId: debtorId,
        recipientEmail: email,
        channel: 'smtp',
        ...loggedMail(mail),
        outcome: 'failed',
        degradeReason: `render_failed:${String(pdf.error)}`,
      }));
      outcomes.push({ debtorId, outcome: 'render_failed', detail: String(pdf.error) });
      continue;
    }
    // The intent commits BEFORE the irreversible act (A11's m-1), in its own transaction. Like every
    // non-`sent` state, it is the send's own bookkeeping and marks no approval (see `markGroup`); a
    // transport that THROWS leaves the outcome unknown, and that does mark (D165). D251: the same write records
    // the attempt for every item whose letter carries an account frozen on it at issue, so a letter whose outcome
    // stays unknown is on the audit trail with the item that names its account (never the IBAN itself).
    // D344: more time agreed since the check above, by another process, undoes the claim: the hold is asked again.
    let claimed = false;
    let stopped = false;
    while (!claimed && !stopped) {
      try {
        claimed = markGroup(ctx, run.id, debtorId, { error: 'dispatching' }, () => {
          if (holdMark(ctx) !== mark) throw new HoldMoved();
          recordReminderAccountAttempt(ctx, run.id, group);
        });
        if (!claimed) break;
      } catch (e) {
        if (!(e instanceof HoldMoved)) throw e;
        stopped = heldMeanwhile(debtorId, group);
      }
    }
    if (stopped) continue;
    if (!claimed) {
      // Another send claimed this debtor since the items were read (a second approval of the same
      // run, D12): never a second transport call. Its letter is out, or on the wire.
      const unsent = ctx.store.db
        .prepare('SELECT COUNT(*) AS n FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND debtor_id = ? AND sent_at IS NULL')
        .get(ctx.workspaceId, run.id, debtorId) as { n: number };
      outcomes.push({ debtorId, outcome: unsent.n === 0 ? 'already_sent' : 'send_outcome_unknown' });
      continue;
    }
    let sent: ReturnType<NonNullable<typeof relay>['send']>;
    try {
      sent = relay.send({
        to: email,
        subject: mail.subject,
        body: mail.body,
        pdfBase64: (pdf.pdf as { base64: string }).base64,
      });
    } catch (e) {
      try {
        ctx.store.commitMarkNow();
      } catch {
        // The transport's error is the one the caller sees; a failed stamp must not replace it.
      }
      throw e;
    }
    if (sent.ok) {
      // G05 §10: one `sent` log row per debtor, recording exactly the words that left. It lands IN THE SAME WRITE as the debtor's `sent_at`, as A11's send records its row with its
      // status (D165 round 2, critic finding 2): two transactions let a death between them leave the
      // letter recorded as sent and its log row never written, since a retry answers `already_sent`.
      // D254 owner answer A: a person may have marked the letter posted while this email was on the wire. The stamp
      // then skips it (`sent_at` stays the posting's), and the success is kept in the dispatch row and one
      // `delivered_after_posting` audit row per item, in the same write.
      let postedFirst = false;
      markGroup(ctx, run.id, debtorId, { sentAt: ctx.clock.now() }, () => {
        recordDispatch(ctx, {
          documentKind: 'dunning_run',
          dunningRunId: run.id,
          contactId: debtorId,
          recipientEmail: email,
          channel: 'smtp',
          ...loggedMail(mail),
          outcome: 'sent',
        });
        postedFirst = recordDeliveryAfterPosting(ctx, run.id, debtorId);
      });
      outcomes.push(postedFirst ? { debtorId, outcome: 'sent', detail: 'posted_first' } : { debtorId, outcome: 'sent' });
      transmitted += 1;
    } else {
      // The port contract: {ok:false} means nothing left the building, so the marker clears and a
      // later retry may transmit once the fault does. The `failed` log row rides the same write.
      markGroup(ctx, run.id, debtorId, { error: `send_failed:${sent.reason}` }, () => recordDispatch(ctx, {
        documentKind: 'dunning_run',
        dunningRunId: run.id,
        contactId: debtorId,
        recipientEmail: email,
        channel: 'smtp',
        ...loggedMail(mail),
        outcome: 'failed',
        degradeReason: sent.reason,
      }));
      outcomes.push({ debtorId, outcome: 'send_failed', detail: sent.reason });
    }
  }

  const remaining = ctx.store.db
    .prepare('SELECT COUNT(*) AS n FROM dunning_item WHERE workspace_id = ? AND run_id = ? AND sent_at IS NULL AND taken_back_on IS NULL')
    .get(ctx.workspaceId, run.id) as { n: number };
  const nothingLeft = remaining.n === 0;
  // A run whose letters were all taken back sent nothing: it stays issued, with nothing left to send.
  if (nothingLeft && [...byDebtor.values()].some((group) => group.every((i) => i.taken_back_on === null))) {
    // D254 owner answer A: a run a posting already closed keeps the moment it was closed.
    ctx.store.db
      .prepare(`UPDATE dunning_run SET status = 'sent', sent_at = ? WHERE workspace_id = ? AND id = ? AND status = 'issued'`)
      .run(ctx.clock.now(), ctx.workspaceId, run.id);
  }
  const row = readRun(ctx, run.id) as RunRow;
  const stillHeld = back.stillHeld.filter((h) => !outcomes.some((o) => o.debtorId === h.debtorId && o.outcome === 'sent'));
  const view = runView(ctx, row);
  const stuck = ((view['waitingLetters'] ?? []) as { debtorId: string; wayOut: string }[]).find((l) =>
    stillHeld.some((h) => h.debtorId === l.debtorId && h.reason !== 'agreed_while_sending'),
  );
  const result = ok({
    ...view,
    transmitted,
    outcomes,
    skippedSettled,
    ...(back.takenBack.length > 0 ? { takenBack: back.takenBack } : {}),
    ...(stillHeld.length > 0 ? { heldForMoreTime: stillHeld } : {}),
    // In words, not only by the code: how a letter this send could not take back gets free.
    ...(stuck === undefined ? {} : { wayOut: stuck.wayOut }),
  });
  if (nothingLeft) {
    // Memoise the settled outcome so a retry replays it byte-identically without a render.
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'send_dunning_run', () => result);
  }
  return result;
}

/**
 * Commit one debtor group's outbound state in its own transaction (never inside another unit), with
 * `log` (the G05 §10 dispatch row that records this outcome) inside the same transaction, so the
 * outcome and its log row land together or not at all.
 *
 * D165 (follow-up critic, 14.10.2026): every state but `sentAt` (the `dispatching` intent, `no_email`,
 * `render_failed`, `send_failed`) records a letter that did NOT leave, so it runs under
 * `withoutCommitMark` and never marks an approval's act as having run: a run that sent nothing stays
 * rejectable. A `sentAt` is the act, and marks.
 */
function markGroup(
  ctx: WorkspaceContext,
  runId: string,
  debtorId: string,
  state: { sentAt?: string; error?: string },
  log?: () => void,
): boolean {
  if (state.sentAt === undefined) return ctx.store.withoutCommitMark(() => writeGroup(ctx, runId, debtorId, state, log));
  return writeGroup(ctx, runId, debtorId, state, log);
}

function writeGroup(
  ctx: WorkspaceContext,
  runId: string,
  debtorId: string,
  state: { sentAt?: string; error?: string },
  log?: () => void,
): boolean {
  return ctx.store.tx(() => {
    if (state.error === 'dispatching') {
      // THE CLAIM (D165 follow-up critic finding 6, probe DBL; the security review's fail-open state
      // drift): the group is read again INSIDE this transaction, which holds the write lock, and claimed
      // only when no letter of it has left and no other send is on the wire. Two processes approving
      // one run read their items before the loop; without this the second sent a letter the first had
      // already sent. A group taken meanwhile is not claimed (`false`), and nothing is written.
      const taken = ctx.store.db
        .prepare(
          `SELECT COUNT(*) AS n FROM dunning_item
            WHERE workspace_id = ? AND run_id = ? AND debtor_id = ?
              AND (sent_at IS NOT NULL OR taken_back_on IS NOT NULL OR send_error = 'dispatching')`,
        )
        .get(ctx.workspaceId, runId, debtorId) as { n: number };
      if (taken.n > 0) return false;
    }
    if (state.sentAt !== undefined) {
      // Never over a letter that has already left (D254 owner answer A: a posting recorded while the email was on the
      // wire keeps its `sent_at`). Under the write lock, so a posting that commits first always wins.
      ctx.store.db
        .prepare(
          `UPDATE dunning_item SET sent_at = ?, send_error = NULL
            WHERE workspace_id = ? AND run_id = ? AND debtor_id = ? AND sent_at IS NULL`,
        )
        .run(state.sentAt, ctx.workspaceId, runId, debtorId);
    } else {
      ctx.store.db
        .prepare(
          `UPDATE dunning_item SET send_error = ?
            WHERE workspace_id = ? AND run_id = ? AND debtor_id = ? AND sent_at IS NULL`,
        )
        .run(state.error ?? null, ctx.workspaceId, runId, debtorId);
    }
    log?.();
    return true;
  });
}
