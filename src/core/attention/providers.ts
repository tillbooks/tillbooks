/**
 * G15's provider registry: which module queues meet in the hub, as they actually are today.
 *
 * The design's §5a surveyed ten candidate queues and found that only two were registrable on the
 * day-one engine: a provider needs a REGISTERED read capability, a ROUTED deep link and a TRUE count.
 * A35 then landed the pieces the agent queue needed, and the friction pass (F-01 / F-07, 2026-09-05)
 * added A25's flags, so four queues register today: the Vorschläge, the Abgleich, the Markierungen
 * and the Mahnläufe.
 *
 * Each provider spreads in as ONE registration, so several modules appending at once collide over a
 * line rather than a block (the `fxActions` precedent). A provider's `count` is a real COUNT query,
 * never the length of its `list`: A20's 1000-row ceiling is the finding that makes this load-bearing,
 * and `assertProvidersRegistrable` refuses any provider whose count equals its list length on a
 * fixture larger than the cap.
 *
 * THE ROW CARRIES ITS DECISION (F-01). Every item names the exits the owning surface offers as
 * `decisionOptions`, each an EXISTING registry write with its fixed input and a deterministic
 * per-item idempotency key, plus the reason the item is pending and the D118 C4 consequence sentence
 * of the write. The hub still mints no verb: it calls what the item declares, under that verb's own
 * A24 gate, and nothing else.
 */

import { noteWithdrawnSql } from '../review/notes.js';
import type { WorkspaceContext } from '../context.js';
import { entryTextFor } from '../settlement/entryText.js';
import { listUnmatchedIncoming } from '../banking/index.js';
import { listDunningRuns } from '../dunning/index.js';
import { dialCapabilityForCall, CONSEQUENCE_FOR_ACTION } from '../agent/index.js';
import { AGENT_ACTOR, isTokenActor, SERVED_MEMBER_ACTOR_PREFIX } from '../access/actors.js';
import { checklistItemsDueProvider } from '../checklists/attentionProvider.js';
import { heldBackAcceptedProvider, heldBackDueProvider } from '../debtors/heldBackAttention.js';
import { tasksDueProvider } from '../tasks/attentionProvider.js';
import { bankActivationProvider, bankKeysReviewProvider } from '../banking/ebics/attentionProvider.js';
import { bankAccountWatchProvider } from '../banking/accountBalances.js';
import { bankFetchFailedProvider, bankLinesWaitingProvider, bankStatementGapProvider } from '../banking/attentionProviders.js';
import { settlementZeroPayoutProvider } from '../settlement/attentionProvider.js';
import { autopilotProvider } from '../banking/autopilotAttention.js';
import type { ActorKind, AttentionDecisionOption, AttentionItem, AttentionKind, QueueProvider } from './types.js';
import { vorschlagProvider } from './vorschlaege.js';
import { salesLineDirectionProvider } from '../sales/salesLineAttention.js';
import { projectCeilingProvider } from '../billing/attentionProvider.js';
import { retainerAttentionProvider } from '../retainers/attentionProvider.js';
import { recurringAttentionProvider } from '../recurring/attentionProvider.js';
import { assetWarrantyDueProvider } from '../assets/warranty.js';
import { automationClockProvider } from '../automation/timedRules.js';
import { ruleStoppedProvider } from '../automation/stopped.js';
import { backupTroubleProvider } from '../data/backupSchedule.js';
import { copyRuleRefusedProvider } from '../settlement/copyRuleAttention.js';
import { settlementClearingLeftProvider } from '../settlement/clearingLeftAttention.js';
import { assetRunPreparedProvider } from '../assets/autoRun.js';
// D243 R02 (ka-count-frequency): the count reminder, defined beside the count engine.
import { cashCountDueProvider } from '../cash/count/attention.js';
import { cashBookStaleProvider, cashDepositWaitingProvider } from '../cash/book/attention.js';
// D236 Einkauf (REQ): the requisition approvals and the reorder Pendenzen.
import { requisitionApprovalsProvider, reorderDueProvider } from '../procurement/attentionProvider.js';
// D343: the higher credit limits that wait for a second person.
import { creditLimitRequestsProvider } from '../sales/creditLimitAttention.js';
// D236 Einkauf (slice LC, ek-ch-evv): a landed-cost voucher with Einfuhrsteuer and no Veranlagungsverfügung.
import { landedCostEvvProvider } from '../procurement/landedCostAttention.js';
// D236 Einkauf (slice C2): overdue deliveries, the expected Einfuhrsteuer and the Bezugsteuer threshold.
import { poOverdueProvider, importVatExpectedProvider, bezugThresholdProvider } from '../procurement/swissFormsAttention.js';
// I1 (23.12.2026): the receipts under review in the Belegeingang.
import { capturesWaitingProvider } from '../purchase/captureAttention.js';
import { restoredAgentPowersProvider } from '../data/restoredPowerAttention.js';
import { billSeriesProvider } from '../purchase/billSeriesAttention.js';
import { supplierPrepaymentsOpenProvider } from '../purchase/prepaymentAttention.js';
import { setupVatHintProvider } from '../onboarding/vatHintProvider.js';

// D178: the Vorschläge queues, their filing and the batch reach live in `vorschlaege.ts`.
export { BANK_VORSCHLAG_VERBS, BATCHABLE_VERBS, isBankVorschlag, isBankVorschlagVerb, isBatchable } from './vorschlaege.js';

/**
 * D178 point 11: a provider whose module the hub does not own takes its kind HERE, at its registration
 * line, so the module's own file stays untouched (the EBICS providers belong to the bank nodes). A copy
 * with the kind set; the provider's functions are its own (none of them reads `this`).
 */
export function withKind(provider: QueueProvider, kind: AttentionKind): QueueProvider {
  return { ...provider, kind };
}

/**
 * The routed owning surfaces a provider's deep link may target. Hand-maintained here (the engine
 * cannot import the Studio router, which is TSX), and proved to be a subset of the real app
 * `SURFACES` map by `app/src/surfaces/Attention/Attention.routes.test.tsx`. A provider whose
 * `deepLinkRoute` is not in this set fails registration, which is how the design's row 2.3 dead end
 * (a hub row that opens a Placeholder) is designed out rather than handled.
 */
export const ROUTED_SURFACES: ReadonlySet<string> = new Set(['/bank', '/dunning', '/agent', '/journal', '/abschluss', '/bank-accounts', '/tasks', '/umsatz', '/documents', '/recurring', '/assets', '/depreciation-runs', '/kasse', '/requisitions', '/landed-costs', '/purchasing', '/goods-receipts', '/bills', '/einrichten', '/wechselkurse', '/automations', '/capture-inbox', '/operations/backups', '/contacts', '/projects', '/attention']);

/**
 * The OP3 entity kinds the providers reference, hoisted to consts rather than written inline.
 *
 * A provider is NOT an audit emitter: it composes reads and posts nothing. But an inline kind literal
 * sitting just before the id field has the exact shape `audit-vocabulary.test.ts` scans `src/` for as
 * an `AuditPort.record` call, so an inline literal here would false-positive that scraper into
 * demanding an audit-vocabulary label for a kind nothing audits. Referencing a const keeps the item
 * shape honest and keeps the provider out of the audit scan.
 */
const QR_MATCH_ENTITY_KIND = 'reconciliation_match';
const DUNNING_RUN_ENTITY_KIND = 'dunning_run';
const REVIEW_FLAG_ENTITY_KIND = 'journal_entry';

/** Read one Ok field defensively: a shape the provider cannot read is a failed provider (it throws). */
function okOrThrow(res: { ok: boolean } & Record<string, unknown>, queueId: string): Record<string, unknown> {
  if (res.ok !== true) {
    throw new Error(`attention provider '${queueId}' read failed: ${String((res as { error?: unknown }).error)}`);
  }
  return res;
}

/** The rows of a shared read that answers newest first, the longest waiting first; rows of one day stay as the read gave them. */
function oldestFirst(rows: readonly Record<string, unknown>[], day: string): Record<string, unknown>[] {
  const at = (r: Record<string, unknown>): string => String(r[day] ?? '');
  return [...rows].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
}

/**
 * The D118 C4 sentence for a write, resolved from the engine's dial map and NOTHING else: the Studio
 * key the Vorschlag card already renders (`agent.consequence.<capability>`) and the English sentence
 * `registry.ts` applies onto the action. A verb the map does not govern gets `null` twice: the
 * Studio then renders no sentence rather than inventing one.
 */
function consequenceOf(verb: string, payload: Readonly<Record<string, unknown>> = {}): { consequenceKey: string | null; consequence: string | null } {
  // Per CALL, not per name: an input-keyed rule (G22's ePortal attestation) governs one payload of a
  // verb the name-keyed map does not list. This is for a write the row CAN MAKE; a Vorschlag that was
  // already drafted takes `draftedConsequenceOf` instead (critic F1, D141.5 R4-1).
  const capability = dialCapabilityForCall(verb, payload);
  const sentence = CONSEQUENCE_FOR_ACTION[verb];
  return {
    consequenceKey: capability === undefined ? null : `agent.consequence.${capability}`,
    consequence: sentence ?? null,
  };
}

/**
 * Who an actor id is, in words (critic F5; DESIGN.md C3: an agent origin is named in words, a
 * machine id never reaches the screen). The two D13 seats are named by their kind; a served member
 * (`member:<user_id>`, and any embedder that bound a `user.actor_id`) resolves to the display name
 * the A24 read model knows, falling back to the email the Members surface shows; anything else is
 * `unknown` and carries no name, so the Studio says "Markiert" rather than printing the id.
 */
function describeActor(ctx: WorkspaceContext, actor: string | null): { kind: ActorKind; name: string | null } {
  if (actor === null || actor === '') return { kind: 'unknown', name: null };
  if (actor === AGENT_ACTOR) return { kind: 'agent', name: null };
  if (actor === 'studio') return { kind: 'studio', name: null };
  // D264: a personal API token is a machine acting for a person: named as the agent it is.
  if (isTokenActor(actor)) return { kind: 'agent', name: null };
  const user = ctx.store.db
    .prepare(`SELECT display_name, email, kind FROM user WHERE actor_id = ? LIMIT 1`)
    .get(actor) as { display_name: string | null; email: string | null; kind: string | null } | undefined;
  if (user === undefined) return { kind: 'unknown', name: null };
  if (user.kind === 'agent') return { kind: 'agent', name: null };
  const name = user.display_name ?? user.email;
  // A bound user with neither a name nor an email is a seat, not a person to name; a served member
  // always has at least the email the invite went to.
  if (name === null && !actor.startsWith(SERVED_MEMBER_ACTOR_PREFIX)) return { kind: 'unknown', name: null };
  return { kind: 'member', name };
}

/** A `link` option: opens the owning surface for the case the row cannot settle by itself. */
function openOption(labelKey: string, deepLink: AttentionItem['deepLink']): AttentionDecisionOption {
  return { id: 'open', verb: null, labelKey, role: 'link', input: {}, deepLink };
}

/**
 * A21, the Abgleich queue: every HAND-TYPED incoming credit still `open` (unmatched). A credit an imported
 * camt line carries is decided on the bank inbox only (A39 L2, spec C2): its row is left out here, so
 * this queue offers no verb that would refuse `use_bank_inbox`. Such a credit is known by the declared
 * `bank_txn.credit_id` or a non-null `reconciliation_match.bank_txn_id`. The credit is the pending
 * decision ("which invoice, if any, does this payment settle?").
 *
 * The exits are A21's own: `apply_qr_match` against the LIVE score's invoice (`full` for a `high` score
 * and for a surplus, `partial` only when the amount is short, so a short credit is never written off
 * from the hub while an over-payment settles the invoice and parks its surplus as Guthaben, the same
 * posting either mode would make) and `override_qr_match` with `action: 'dismiss'` ("Keine
 * Kundenzahlung"). The hand-picked case (a `none` score, a currency question) is the agent's, over MCP.
 * The reason code is the score's own (`QR_MATCH_REASONS`).
 */
const HAND_TYPED_OPEN_CREDITS = `SELECT m.id AS id FROM reconciliation_match m
  WHERE m.workspace_id = ? AND m.status = 'open' AND m.bank_txn_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM bank_txn t WHERE t.workspace_id = m.workspace_id AND t.credit_id = m.id)`;

const qrMatchProvider: QueueProvider = {
  queueId: 'qr_match',
  labelKey: 'attention.queue.qrMatch',
  area: 'bank',
  // D178: a Hinweis. The money is already in the books; which invoice it settles is housekeeping.
  kind: 'note',
  readCapability: 'read_sales',
  rank: 10,
  freshness: 'live',
  dismissal: 'module_dismiss',
  deepLinkRoute: '/bank',
  count(ctx: WorkspaceContext): number {
    const row = ctx.store.db
      .prepare(`SELECT COUNT(*) AS n FROM (${HAND_TYPED_OPEN_CREDITS})`)
      .get(ctx.workspaceId) as { n: number };
    return row.n;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const res = okOrThrow(listUnmatchedIncoming(ctx, { status: 'open' }) as never, 'qr_match');
    const handTyped = new Set(
      (ctx.store.db.prepare(HAND_TYPED_OPEN_CREDITS).all(ctx.workspaceId) as { id: string }[]).map((r) => r.id),
    );
    const items = (Array.isArray(res.items) ? (res.items as Record<string, unknown>[]) : []).filter((c) => handTyped.has(String(c.creditId)));
    return oldestFirst(items, 'valueDate').slice(0, opts.limit).map((c) => {
      const payer = typeof c.payerName === 'string' && c.payerName.length > 0 ? c.payerName : '';
      const bank = typeof c.bankAccountName === 'string' ? c.bankAccountName : '';
      const creditId = String(c.creditId);
      const score = (c.score ?? {}) as Record<string, unknown>;
      const confidence = typeof score.confidence === 'string' ? score.confidence : 'none';
      const reason = typeof score.reason === 'string' ? score.reason : null;
      const suggestedInvoiceId = typeof score.invoiceId === 'string' ? score.invoiceId : null;
      const suggestedInvoiceNumber = typeof score.invoiceNumber === 'string' ? score.invoiceNumber : null;
      // The decision generation: a row re-opened by an unmatch carries a new `decidedAt`, so the
      // same hub decision on it is a NEW question under a new key rather than a replay of the old.
      const generation = typeof c.decidedAt === 'string' && c.decidedAt !== '' ? c.decidedAt : 'new';
      // The bank inbox lists bank lines and never a hand-typed credit (spec §4.6), so the row does not send the
      // person there: it opens the invoice the payment seems to settle, and with none it opens nothing.
      const deepLink = { route: suggestedInvoiceId === null ? '' : `/documents/${suggestedInvoiceId}`, params: {} };

      const options: AttentionDecisionOption[] = [];
      // A currency question and an already-settled invoice are hand-picked cases: the score names an
      // invoice but the hub must not settle against it. `high` and the amount-delta mediums are safe.
      const applicable =
        suggestedInvoiceId !== null &&
        (confidence === 'high' || (confidence === 'medium' && (reason === 'amount_short' || reason === 'amount_over')));
      if (applicable) {
        // The mode names the write honestly (critic F6): `partial` is a SHORTFALL the person accepts
        // as a part payment; a surplus covers the invoice, so it applies in `full` under the label
        // "Übernehmen", exactly as the high-score path of the old Abgleich did. The engine books
        // the same rows for a surplus in either mode (the write-off is zero and the excess parks
        // unallocated), so this changes the word the call carries, never the posting.
        const mode = confidence === 'high' || reason === 'amount_over' ? 'full' : 'partial';
        options.push({
          id: 'apply',
          verb: 'apply_qr_match',
          // D178 (the design judge): the job is to ASSIGN the payment; "Zuordnen", the shortfall said as a part.
          labelKey: reason === 'amount_short' ? 'attention.act.assignPartial' : 'attention.act.assign',
          role: 'primary',
          input: {
            creditId,
            invoiceId: suggestedInvoiceId,
            mode,
            idempotencyKey: `attention:apply:${ctx.workspaceId}:${creditId}:${suggestedInvoiceId}:${mode}:${generation}`,
          },
          humanConfirm: true,
          capability: 'pay',
        });
      }
      options.push({
        id: 'dismiss',
        verb: 'override_qr_match',
        labelKey: 'qrmatch.overrideDismiss',
        role: applicable ? 'secondary' : 'primary',
        input: {
          creditId,
          action: 'dismiss',
          idempotencyKey: `attention:dismiss:${ctx.workspaceId}:${creditId}:${generation}`,
        },
        humanConfirm: true,
        capability: 'pay',
      });

      const item: AttentionItem = {
        queueId: 'qr_match',
        entityKind: QR_MATCH_ENTITY_KIND,
        entityId: creditId,
        titleKey: 'attention.item.qrMatch.title',
        titleParams: {},
        subtitleKey: 'attention.item.qrMatch.subtitle',
        subtitleParams: { payer, bank },
        ...(typeof c.amountMinor === 'number' ? { amountMinor: c.amountMinor } : {}),
        ...(typeof c.currency === 'string' ? { currency: c.currency } : {}),
        since: String(c.valueDate ?? ''),
        urgency: 'open',
        deepLink,
        decisionOptions: options,
        suggestedInvoiceId,
        suggestedInvoiceNumber,
        reasonCode: reason,
        reasonKey: reason === null ? null : `qrmatch.reason.${reason}`,
        // The sentence describes the write the row can MAKE (D118 C4: the floor of honesty about the
        // write). `apply_qr_match` books a payment; a dismiss books nothing, so a row whose only
        // exit is the dismiss carries no sentence rather than a posting that will not happen.
        ...(applicable ? consequenceOf('apply_qr_match') : { consequenceKey: null, consequence: null }),
      };
      return item;
    });
  },
};

/**
 * A15, the Mahnlauf queue: every dunning run still `proposed` (awaiting the human's Freigabe). A
 * proposal is a STORED row, and the title names the decision ("Mahnlauf wartet auf Freigabe"), never
 * a fact about the underlying invoices, so composing it stays honest even when the world has overtaken
 * the proposal (design row 11.1): the pending thing is the decision, and A15 can answer that cheaply.
 *
 * The exit is A15's own `issue_dunning_run` (it re-checks every item against the OP-Liste as of
 * today before freezing anything, so issuing from the hub is exactly issuing from `/dunning`), plus
 * the link into the run for a person who wants to read the items first. A15 has no discard verb; a
 * proposal that should not go out is superseded by the next proposal (the queue's declared dismissal).
 */
const dunningRunProvider: QueueProvider = {
  queueId: 'dunning_run',
  labelKey: 'attention.queue.dunningRun',
  area: 'sales',
  // D178 (the design judge, 21.10.2026): a proposed Mahnlauf waits for a person's Freigabe, so it is
  // approved like a Vorschlag (Genehmigen), not merely noted. It is never batchable: its issue is its own act.
  kind: 'approve',
  readCapability: 'read_sales',
  rank: 20,
  freshness: 'stored',
  dismissal: 'supersede',
  deepLinkRoute: '/dunning',
  count(ctx: WorkspaceContext): number {
    const row = ctx.store.db
      .prepare(`SELECT COUNT(*) AS n FROM dunning_run WHERE workspace_id = ? AND status = 'proposed'`)
      .get(ctx.workspaceId) as { n: number };
    return row.n;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const res = okOrThrow(listDunningRuns(ctx, { status: 'proposed' }) as never, 'dunning_run');
    const runs = oldestFirst(Array.isArray(res.runs) ? (res.runs as Record<string, unknown>[]) : [], 'runDate');
    return runs.slice(0, opts.limit).map((r) => {
      const runId = String(r.runId);
      const deepLink = { route: '/dunning', params: { runId } };
      return {
        queueId: 'dunning_run',
        entityKind: DUNNING_RUN_ENTITY_KIND,
        entityId: runId,
        titleKey: 'attention.item.dunningRun.title',
        titleParams: {},
        // D178: "1 Rechnung", never "1 Rechnungen".
        subtitleKey: r.itemCount === 1 ? 'attention.item.dunningRun.subtitleOne' : 'attention.item.dunningRun.subtitle',
        subtitleParams: {
          count: typeof r.itemCount === 'number' ? r.itemCount : 0,
          date: String(r.runDate ?? ''),
        },
        since: String(r.runDate ?? ''),
        urgency: 'open',
        deepLink,
        decisionOptions: [
          {
            id: 'issue',
            verb: 'issue_dunning_run',
            labelKey: 'attention.act.issueDunningRun',
            role: 'primary',
            input: { runId, idempotencyKey: `attention:issue:${ctx.workspaceId}:${runId}` },
            humanConfirm: true,
            capability: 'dun',
          },
          openOption('attention.act.openDunning', deepLink),
        ],
        ...consequenceOf('issue_dunning_run'),
      } satisfies AttentionItem;
    });
  },
};


/**
 * A25, the Markierungen queue (F-07's hub part, J4.4): every posted entry whose LATEST review event
 * is a flag. The flag lives on `/review` and reached nobody outside it; here it reaches the person
 * who must fix the posting. The flag is metadata (the posted rows are untouched), and the correction
 * is a reversal plus a fresh posting on `/journal`, which is where the row's link opens. Resolving
 * the flag is A25's own `approve_entry` (the only event that moves an entry out of `flagged`), keyed
 * per flag event so a flag raised again after an approval is a new question.
 *
 * "For the current member" is answered by the read gate, not by an assignee: A25 flags carry none,
 * and a flag hidden from a colleague who could fix it is the dead end this queue exists to remove.
 * The reviewer is carried as the actor id the event stores; the surface renders it in words.
 */
const reviewFlagProvider: QueueProvider = {
  queueId: 'review_flag',
  labelKey: 'attention.queue.reviewFlag',
  area: 'accounting',
  // D178: a Hinweis. The posting stands; the flag asks for a second look.
  kind: 'note',
  readCapability: 'read_books',
  rank: 15,
  freshness: 'stored',
  dismissal: 'act_only',
  deepLinkRoute: '/journal',
  count(ctx: WorkspaceContext): number {
    const row = ctx.store.db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM journal_entry e
          WHERE e.workspace_id = ? AND e.status = 'posted'
            AND (SELECT r.status FROM entry_review r
                  WHERE r.workspace_id = e.workspace_id AND r.entry_id = e.id
                  ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1) = 'flagged'`,
      )
      .get(ctx.workspaceId) as { n: number };
    return row.n;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const rows = ctx.store.db
      .prepare(
        `SELECT e.id AS entry_id, e.date, e.ref, e.description,
                r.id AS review_id, m.reviewer, r.created_at,
                -- Only the preparation's OWN words are known to name nobody; a note standing in for them is a person's.
                CASE WHEN m.comment <> '' AND NOT (${noteWithdrawnSql('m')}) THEN m.source ELSE 'manual' END AS source,
                -- Who marked it and why comes from the mark itself: its own words, or else those its author stored right
                -- before it, or else after it. A later note, or one taken back, never stands in for them.
                COALESCE(
                  CASE WHEN m.comment <> '' AND NOT (${noteWithdrawnSql('m')}) THEN m.comment END,
                  (SELECT CASE WHEN n.kind = 'comment' AND n.reviewer IS m.reviewer AND NOT (${noteWithdrawnSql('n')}) THEN n.comment END
                     FROM entry_review n
                    WHERE n.workspace_id = m.workspace_id AND n.entry_id = m.entry_id AND n.rowid < m.rowid
                    ORDER BY n.rowid DESC LIMIT 1),
                  (SELECT n.comment FROM entry_review n
                    WHERE n.workspace_id = m.workspace_id AND n.entry_id = m.entry_id AND n.rowid > m.rowid
                      AND n.kind = 'comment' AND n.comment <> '' AND n.reviewer IS m.reviewer AND NOT (${noteWithdrawnSql('n')})
                    ORDER BY n.rowid LIMIT 1)) AS comment
           FROM journal_entry e
           JOIN entry_review r ON r.workspace_id = e.workspace_id AND r.entry_id = e.id
           JOIN entry_review m ON m.workspace_id = e.workspace_id AND m.entry_id = e.id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND r.status = 'flagged'
            AND r.rowid = (SELECT r2.rowid FROM entry_review r2
                            WHERE r2.workspace_id = e.workspace_id AND r2.entry_id = e.id
                            ORDER BY r2.created_at DESC, r2.rowid DESC LIMIT 1)
            AND m.rowid = (SELECT r3.rowid FROM entry_review r3
                            WHERE r3.workspace_id = e.workspace_id AND r3.entry_id = e.id AND r3.kind = 'flag'
                            ORDER BY r3.created_at DESC, r3.rowid DESC LIMIT 1)
          ORDER BY r.created_at ASC, e.id ASC
          LIMIT ?`,
      )
      .all(ctx.workspaceId, opts.limit) as {
      entry_id: string;
      date: string;
      ref: string | null;
      description: string | null;
      review_id: string;
      reviewer: string | null;
      comment: string | null;
      source: string;
      created_at: string;
    }[];
    const textFor = entryTextFor(ctx);
    return rows.map((r) => {
      const deepLink = { route: '/journal', params: { entryId: r.entry_id } };
      // The reviewer in words: the raw actor id rides `proposedBy` for the whoami self-check only,
      // and `reviewer` in the subtitle params is the display NAME (empty for a seat or an unknown).
      const who = describeActor(ctx, r.reviewer);
      return {
        queueId: 'review_flag',
        entityKind: REVIEW_FLAG_ENTITY_KIND,
        entityId: r.entry_id,
        titleKey: 'attention.item.reviewFlag.title',
        titleParams: {},
        subtitleKey: 'attention.item.reviewFlag.subtitle',
        subtitleParams: {
          date: r.date,
          description: textFor(r.entry_id, r.description) ?? r.ref ?? '',
          reviewer: who.name ?? '',
          // A note on a withheld entry can name the payer as its text does; TILL's own preparation names nobody.
          reason: (r.source === 'prepare' ? r.comment : textFor(r.entry_id, r.comment)) ?? '',
        },
        since: r.created_at,
        urgency: 'open',
        deepLink,
        ...(typeof r.reviewer === 'string' ? { proposedBy: r.reviewer } : {}),
        proposedByKind: who.kind,
        proposedByName: who.name,
        decisionOptions: [
          openOption('attention.act.openEntry', deepLink),
          {
            id: 'resolve',
            verb: 'approve_entry',
            labelKey: 'attention.act.resolveFlag',
            role: 'secondary',
            input: {
              entryId: r.entry_id,
              idempotencyKey: `attention:resolve:${ctx.workspaceId}:${r.entry_id}:${r.review_id}`,
            },
            capability: 'review',
          },
        ],
        reasonCode: 'flagged',
        reasonKey: 'attention.item.reviewFlag.reason',
        // `approve_entry` is review metadata, not a dial-governed write: no sentence, none invented.
        ...consequenceOf('approve_entry'),
      } satisfies AttentionItem;
    });
  },
};

/** D178: the bank Vorschläge, under Bank; every other Vorschlag, under System (`vorschlaege.ts`). */
const agentActionBankProvider: QueueProvider = vorschlagProvider('agent_action_bank', 'attention.queue.agentActionBank', 'bank', true);
const agentActionProvider: QueueProvider = vorschlagProvider('agent_action', 'attention.queue.agentAction', 'system', false);

/** The live registry, in rank order. Registration is guarded by `assertProvidersRegistrable`. */
export const ATTENTION_PROVIDERS: readonly QueueProvider[] = [
  // D178: the bank Vorschläge first, under Bank; every other Vorschlag under System.
  agentActionBankProvider,
  agentActionProvider,
  // G04 item 18: the agent's rights a restore switched off, first in «Erledigen». Defined beside that engine, one line. `do`.
  restoredAgentPowersProvider,
  qrMatchProvider,
  reviewFlagProvider,
  dunningRunProvider,
  // G22 (D127): open checklist items due within 14 days, overdue after their date. Defined beside the
  // checklist engine (`src/core/checklists/attentionProvider.ts`) and spread in as one line. D178: a step
  // to carry out (the MWST return included), so `do`, declared here at its registration line.
  withKind(checklistItemsDueProvider, 'do'),
  // D210: the E03 tasks due within `attention.tasks_due_days`, so Aufgaben needs no menu row of its own.
  // Defined beside the task engine (`src/core/tasks/attentionProvider.ts`), one line. `do`.
  withKind(tasksDueProvider, 'do'),
  // D143: a bank that answered HPB while its activation is in progress: the human compares the keys.
  // Defined beside the EBICS engine (`src/core/banking/ebics/attentionProvider.ts`), one line. D178: `do`.
  withKind(bankKeysReviewProvider, 'do'),
  // The activation BEFORE the bank is ready (send INI/HIA, sign and post the INI letter, wait for the
  // bank), mutually exclusive with the review above by construction. Same file, one line. D178: `do`
  // (signing and posting the letter is the person's act even while the bank is the one who waits).
  withKind(bankActivationProvider, 'do'),
  // D150 (A36 §4.7): what the Übersicht missed on 01.10.2026. A failed automatic fetch that waits for a
  // person, every open statement gap, and the bank lines that need a person (minus those a pending
  // Vorschlag already names, which `agent_action` counts). Defined beside the banking engine
  // (`src/core/banking/attentionProviders.ts`), one line each.
  bankFetchFailedProvider,
  bankStatementGapProvider,
  bankLinesWaitingProvider,
  // A19 US-A19.7, US-A19.8: a last statement older than bank.statement_max_age_days (0, the default, is off) and an account
  // under the lowest balance a person set on it (none by default). Defined beside the engine (`accountBalances.ts`). `do`.
  bankAccountWatchProvider,
  // D212 phase B (D216 W3): a processor payout of 0.00 whose members (a sale and its VAT) never reach a bank line.
  // Defined beside the settlement engine (`src/core/settlement/attentionProvider.ts`), one line. `do`.
  settlementZeroPayoutProvider,
  // N04 (D183): the autopilot's daily digest and the Dauerbuchung notes, defined beside the engine. `note`.
  autopilotProvider,
  // D232 S3a (A10 US-A10.7, U3): sales lines a book already held with an input-side VAT code (drafts, open
  // quotes and orders, active schedules). Defined beside the sales engine (`src/core/sales/salesLineAttention.ts`). `do`.
  withKind(salesLineDirectionProvider, 'do'),
  // D234 W1 (B04 US-B04.14, US-B04.23): a Mandat period that failed to draft, and a running period at the alert
  // threshold. Defined beside the B04 engine (`src/core/retainers/attentionProvider.ts`), one line. `do`.
  retainerAttentionProvider,
  // US-B02.35: a project near or over its Kostendach (`src/core/billing/attentionProvider.ts`), one line. `do`.
  projectCeilingProvider,
  // D234 W2 (A12 US-A12.22, US-A12.26): a Serie whose index clause waits to be confirmed, and one flagged unpaid.
  // Defined beside the A12 engine (`src/core/recurring/attentionProvider.ts`), one line. `do`.
  recurringAttentionProvider,
  // D241 (area 11 Anlagen): a warranty that ends within `assets.warranty_reminder_days` (an-mnt-warranty, `note`)
  // and a depreciation run prepared under `assets.auto_run` that waits to be posted (an-run-auto, `do`). Both
  // off by default; defined beside the asset engine (`src/core/assets/warranty.ts`, `autoRun.ts`), one line each.
  assetWarrantyDueProvider,
  assetRunPreparedProvider,
  // D243 R02 (ka-count-frequency): a Kasse in use with no count in the current period of cash.count_frequency.
  // Defined beside the count engine (`src/core/cash/count/attention.ts`), one line. `do`.
  cashCountDueProvider,
  // D243 R01 (ka-book-stale): a Kasse in use with no movement for cash.stale_days days (0, the default, is off).
  cashBookStaleProvider,
  // kasse-4: money on the transit account that is not at the bank after cash.deposit_wait_days days.
  cashDepositWaitingProvider,
  // D236 Einkauf (REQ, ek-req-inbox, ek-need-notify): the approvals the actor may decide, and items below their
  // reorder point under purchasing.reorder_notify. Defined beside the I00 engine, one line each. `do`.
  requisitionApprovalsProvider,
  reorderDueProvider,
  // D236 Einkauf (slice LC, ek-ch-evv): a landed-cost voucher with Einfuhrsteuer and no Veranlagungsverfügung, under
  // `purchasing.evv_check = warn` (off by default). Defined beside the I03 engine, one line. `do`.
  landedCostEvvProvider,
  // D236 Einkauf (slice C2): an order the daily po_overdue_scan reported (purchasing.overdue_event), goods from abroad
  // waiting for their Einfuhrsteuer proof (purchasing.import_vat_reminder), a book not registered over the Bezugsteuer
  // threshold (purchasing.bezug_threshold_check). All off by default. Defined beside the engine, one line each. `do`.
  poOverdueProvider,
  importVatExpectedProvider,
  bezugThresholdProvider,
  // Einrichten (02.12.2026): a book not registered for MWST whose running-year turnover reached
  // setup.vat_hint_turnover (CHF 80'000 by default, 0 off). Defined beside the setup engine, one line. `note`.
  setupVatHintProvider,
  // S20 (D319): a backup or export rule of the agent that the book now refuses (settlement.agent_whole_book_copy).
  // Defined beside that rule (`src/core/settlement/copyRuleAttention.ts`), one line. `do`.
  copyRuleRefusedProvider,
  // A42 section 18 (26.12.2026): money left on a clearing account a source gave up, where the book offers the entry that
  // moves it. Defined beside that offer (`src/core/settlement/clearingLeftAttention.ts`), one line. `do`.
  settlementClearingLeftProvider,
  // G04 item 18: the backup by itself that failed, or none for longer than `backup.warn_days`. `do`.
  backupTroubleProvider,
  // D344 (A16 US-A16.23): an amount a customer held back, on its follow-up day. Defined beside the open items
  // (`src/core/debtors/heldBackAttention.ts`), one line. `do`. The second: an amount the company accepted, until a credit
  // note or a write-off has taken it off.
  heldBackDueProvider,
  heldBackAcceptedProvider,
  // I1 (23.12.2026): a receipt under review in the Belegeingang, under `attention.receipts` (on by default).
  // Defined beside the capture engine (`src/core/purchase/captureAttention.ts`), one line. `do`.
  capturesWaitingProvider,
  // D237 (kr-rec-series): a recurring supplier bill the last run could not make, and periods that wait for a decision.
  // Defined beside the series engine (`src/core/purchase/billSeriesAttention.ts`), one line. `do`.
  billSeriesProvider,
  // A47 (US-A47.4): Anzahlungen to suppliers open longer than `bills.prepayment_review_days` (180; 0 off). Defined beside
  // the Anzahlung engine (`src/core/purchase/prepaymentAttention.ts`), one line. `note`.
  supplierPrepaymentsOpenProvider,
  // M01 US-M01.7: timed rules the book refused to start. Defined beside the G01 engine, one line. `do`.
  automationClockProvider,
  // G01 US-G01.7: a rule that is on and whose last run failed, under `automation.failure_notice` (on by default). `do`.
  ruleStoppedProvider,
  // D343 (C00 US-C00.38): higher credit limits waiting for the second person (contacts.limit_approval, off by default).
  // Defined beside the C00 engine (`src/core/sales/creditLimitAttention.ts`), one line. `do`.
  creditLimitRequestsProvider,
];
