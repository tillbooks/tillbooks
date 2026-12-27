/**
 * D213 (R13 of the MCP-first audit): PREVIEW DIGESTS. An agent previews, shows the person what the preview
 * says, and then commits. Until now only the settlement import could prove the two were the same act
 * (`settlement_review` answers `reviewSha256`, `import_settlement` refuses `review_stale`, A42). Every other
 * preview answered nothing a commit could check, so a book or an input that moved in between was committed
 * unseen. This module generalises the A42 pattern to every preview that has a commit twin.
 *
 * THE DIGEST. A paired preview answers `previewSha256`: the sha256 of a canonical JSON (keys sorted) of its own
 * answer, which is what the commit WOULD do, less the volatile parts it names (`PREVIEW_VOLATILE`: a clock
 * reading). Same book and same input give the same digest; anything the preview shows that moves, moves it.
 *
 * THE CHECK. The commit takes `expectPreviewSha256`. Given, it maps its own input to the preview's
 * (`PREVIEW_PAIRS`), runs the preview again and refuses `preview_stale`, writing nothing, when the digest
 * differs (or the preview now refuses). It runs in the registry's own dispatch of the commit
 * (`ActionDef.aroundCommit`, called by `ctxAction` after the A24 gate and the argument claim), so it holds on
 * both doors, through `call_tool` and the batches, for a G01 firing, and when a person approves a drafted call
 * later: the approval replays `run` with the stored arguments, the digest among them. A drafted call is also
 * checked before it is queued (`prepareDraft`), so the agent hears at once that its preview went stale.
 *
 * ATOMIC. For a commit that writes only the book (`atomic: 'tx'`) the recompute and the verb's own call run in
 * ONE `store.tx` (BEGIN IMMEDIATE; the verb's own transactions nest as savepoints), so no other writer, in this
 * process or another (D12), commits between the check and the write. A commit with a transport (an email, a
 * registry fetch) or a file outside the book is checked right before it runs (`atomic: 'before'`): its steps
 * commit around the transport on purpose (D165), and one transaction around them would undo that.
 *
 * A REPLAY IS NOT RE-CHECKED. A commit whose idempotencyKey is already spent (`idempotency_args`) answers its
 * first outcome; recomputing the preview after the act moved the book would refuse an honest retry.
 *
 * A WITHHELD PREVIEW GIVES NO DIGEST. `dispatch_preview` answers `withheld` to a caller who may not read the
 * document: nothing was shown, so there is no receipt, and a digest of the real content would let a caller test
 * guesses at it. The commit's recompute never answers its content, so it runs unwithheld (`COMMIT_RECOMPUTE`):
 * what one person saw stays valid when another, who may send but not read, approves it.
 *
 * THE SETTING (D172). `agent.require_preview_digest` (`off` default | `on`): on, an agent seat
 * (`isGovernedSeat`) calling a paired commit without `expectPreviewSha256` is refused `invalid_input`, field
 * `expectPreviewSha256`, reason `preview_digest_required`, direct or drafted. A person's call is never
 * affected, an approval included. Human-only, owned by `manage_agent_dial`.
 *
 * WHAT THE DIGEST COVERS. What the preview answers, plus every commit field that changes what is booked or sent
 * but that the preview's engine does not take (`folded`: the recipient `email`, the granted plugin scopes, the
 * effective date, `saveMapping`, `allowDuplicateEntries`, the payment `intent`). The preview accepts each such
 * field, shows it back under `commitFields`, and folds its value into `previewSha256`; the commit folds its own
 * value into the recompute, so a field changed between preview and commit refuses `preview_stale`. Only a field
 * that cannot change what is booked or sent stays outside (`commitOnly`, each with its reason). The guard test
 * holds every commit field to one of mapped, folded, commit-only or transport.
 */

import { createHash } from 'node:crypto';

import type { ActionDef, ActionInput, ApiDeps } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { err } from '../core/result.js';
import { isGovernedSeat } from '../core/access/index.js';
import { getSetting } from '../core/settings/settings.js';
import { dispatchPreviewForCommit } from '../core/customization/dispatch.js';
import type { DispatchPreviewInput } from '../core/customization/dispatch.js';
import { notOwnSeat } from '../core/customization/prefs.js';
import { normalizeAccountRefs } from './input-boundary.js';

/** The setting that carries the rule (D172). */
export const REQUIRE_PREVIEW_DIGEST_SETTING = 'agent.require_preview_digest';

/** The refusal code of a commit whose preview went stale. */
export const PREVIEW_STALE = 'preview_stale';

/** One preview and the commit that acts on the same input. */
export interface PreviewPair {
  readonly preview: string;
  readonly commit: string;
  /** Commit field to preview field, copied when the commit call gives it. */
  readonly fields: Readonly<Record<string, string>>;
  /** Preview fields fixed for this pair (`dispatch_preview`'s `documentKind`). */
  readonly fixed?: Readonly<Record<string, unknown>>;
  /**
   * Commit fields that change what is booked or sent but that the preview's engine does not take: the preview
   * accepts each under the same name, shows it back (`commitFields`) and folds it into the digest.
   */
  readonly folded?: readonly string[];
  /** Commit fields outside the digest, each with why it cannot change what is booked or sent. */
  readonly commitOnly: Readonly<Record<string, string>>;
  /** `tx`: recompute inside the commit's transaction. `before`: right before it (a transport or a file). */
  readonly atomic: 'tx' | 'before';
  /** Why a pair is `before` (required then). */
  readonly why?: string;
}

/** Why a send's `confirmed` stays outside the digest. */
const CONFIRMED_WHY =
  'the P8 yes to send at all, never what is sent; an approval injects it (APPROVAL_CONFIRMS_FIELD), so folding it would refuse every approved send';

/** Fields every commit carries that are never part of what it does. */
export const TRANSPORT_FIELDS: readonly string[] = ['workspaceId', 'idempotencyKey', 'agentReason', 'expectPreviewSha256'];

/**
 * THE PAIRING TABLE. Every preview verb that has a commit twin acting on the same input. A preview may pair
 * with more than one commit (`dispatch_preview`); a commit pairs with exactly one preview.
 */
export const PREVIEW_PAIRS: readonly PreviewPair[] = [
  {
    preview: 'preview_payment',
    commit: 'record_payment',
    fields: same('direction', 'date', 'amountMinor', 'currency', 'fxRate', 'bankAccountId', 'counterpartyKind', 'counterpartyId', 'reference', 'allocations', 'onAccountMinor', 'onAccountKind', 'source', 'seenOpen', 'duplicateReason', 'overrideHold', 'overrideHoldReason'),
    folded: ['intent', 'refundReason'],
    commitOnly: { expectedRefundOver: 'what the caller saw as too much: it can only refuse (refund_credit_moved), never change what books', duplicateReasonFor: 'the earlier payments the reason was given for: it can only refuse (duplicate_payments_changed), never change what books' },
    atomic: 'tx',
  },
  {
    // US-A18.25: which credit settles which bill, and what is left to transfer, as the bar shows it before the click.
    preview: 'preview_payment_batch',
    commit: 'create_payment_batch',
    fields: same('itemIds', 'items', 'executionDate', 'openCredits'),
    folded: ['bankAccountId'],
    commitOnly: {
      confirmConversion: 'the yes to paying from an account in another currency: without it the run is refused, with it the same bills are paid',
      setOffOnly: 'it can only refuse, never change which credit settles which bill: a selection the credits cover whole is refused without it (nothing_to_transfer), any other is refused with it (credits_do_not_cover)',
    },
    atomic: 'tx',
  },
  {
    preview: 'preview_bank_opening_balance',
    commit: 'set_bank_opening_balance',
    fields: same('bankAccountId', 'amountMinor', 'currency', 'date', 'fxRate'),
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'preview_opening_balances',
    commit: 'set_opening_balances',
    fields: same('asOf', 'lines', 'differenceAccount', 'reference', 'description'),
    commitOnly: {},
    atomic: 'tx',
  },
  // D285 KR1 (US-A01.K28): the link run inserts exactly the rows its dry run names; the digest pins that plan.
  {
    preview: 'project_line_link_preview',
    commit: 'project_line_link',
    fields: {},
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'preview_opening_import',
    commit: 'import_opening_balances',
    fields: same('format', 'mapping', 'rows', 'asOf', 'differenceAccount', 'reference'),
    commitOnly: { dryRun: 'dryRun true writes nothing at all; false books exactly what the digest covers' },
    atomic: 'tx',
  },
  {
    preview: 'bank_csv_preview',
    commit: 'import_bank_statement',
    fields: same('bankAccountId', 'content', 'contentBase64', 'mapping', 'fill', 'format', 'sheet'),
    folded: ['saveMapping', 'allowDuplicateEntries'],
    commitOnly: { fileName: 'a label kept with the statement; the lines, amounts and dates come from the content' },
    atomic: 'tx',
  },
  {
    preview: 'migration_preview_step',
    commit: 'migration_commit_step',
    fields: same('planId', 'stepId'),
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'preview_open_items',
    commit: 'import_open_items',
    fields: same('planId', 'side', 'rows', 'priorYearDetail'),
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'gl_archive_preview',
    commit: 'gl_archive_import',
    fields: same('planId', 'stepId'),
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'po_amendment_preview',
    commit: 'po_amendment_apply',
    fields: same('amendmentId'),
    commitOnly: {
      actor: 'the free-text name recorded beside the new version; what is applied is the stored amendment',
      // D236: the apply's reason is audit text (`reason = COALESCE(?, reason)` on the amendment row).
      reason: 'the audit reason stored on the amendment (the drafted one is kept when none is given); what is applied is the stored amendment',
    },
    atomic: 'tx',
  },
  {
    preview: 'asset_disposal_preview',
    commit: 'asset_dispose',
    fields: same(
      'assetId', 'disposalDate', 'proceedsRappen', 'proceedsAccountId', 'gainLossAccountId', 'reason', 'counterpartyName', 'notes',
      'proceedsInvoiceId', 'proceedsPaymentId', 'proceedsBooking', 'proceedsBookingReason', 'crossYearSale', 'crossYearSaleReason',
      // D241 an-disp-related, an-disp-trade-in: they change the warnings and (trade-in) the proceeds check.
      'relatedParty', 'marketValueRappen', 'tradeIn',
    ),
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'asset_reduce_cost_preview',
    commit: 'asset_reduce_cost',
    fields: same('assetId', 'date', 'amountRappen', 'debitAccountId', 'vendorCreditId', 'refundOf', 'taxCode', 'inputTaxRappen', 'vatAccountId', 'treatment', 'correctionAccountId', 'depreciationStartDate'),
    commitOnly: { description: 'the text of the booking, kept with the entry; it changes no figure', reason: 'the optional audit reason; it changes no figure' },
    atomic: 'tx',
  },
  {
    // D241 an-ch-private-use: the period's lines are what the post books.
    preview: 'asset_private_share_preview',
    commit: 'asset_private_share_post',
    fields: same('period', 'excludeAssetIds', 'excludeReason'),
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'goods_receipt_preview',
    commit: 'goods_receipt_post',
    fields: same('grId'),
    // D236 (ek-gr-short): `rest: close` waives the order's open rest in the same transaction, so it changes what
    // the post does and is folded into the digest; the reason is the audit text on the receipt's event.
    folded: ['rest'],
    commitOnly: {
      reason: 'the audit reason recorded on the receipt\'s rest_closed event; what is received and closed is the receipt and rest',
      // D299: the site-block override changes no booked figure. It only lifts a refusal at a refusing site, and it is
      // recorded once with its reason on the item_block_override row; what is received is the receipt as previewed.
      overrideBlock: 'D299: lifts a site refusal only (no amount, quantity or account changes), recorded on item_block_override',
      overrideReason: 'D299: the audit reason stored on the item_block_override row',
    },
    atomic: 'tx',
  },
  {
    preview: 'landed_cost_allocate_preview',
    commit: 'landed_cost_allocate_confirm',
    fields: same('voucherId', 'method', 'manualShares'),
    folded: ['effectiveDate'],
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'vat_settlement_preview',
    commit: 'vat_settlement_post',
    fields: same('period'),
    commitOnly: {},
    atomic: 'tx',
  },
  {
    preview: 'preview_plugin_install',
    commit: 'install_plugin',
    fields: same('source', 'packageRef'),
    folded: ['grantedScopes'],
    commitOnly: {},
    atomic: 'before',
    why: 'a registry source fetches the bundle over the network',
  },
  {
    preview: 'dispatch_preview',
    commit: 'send_invoice',
    fields: { invoiceId: 'documentId' },
    fixed: { documentKind: 'invoice' },
    folded: ['email'],
    commitOnly: {
      confirmed: CONFIRMED_WHY,
      // S1a (D232): the audited reason lifts the needs_qr_bill refusal only; the recipient, the text and the stored
      // PDF the preview shows are the same with or without it, and the reason lands in the audit chain.
      withoutPaymentPartReason: 'the audited reason to send an invoice issued without a payment part: the message and the stored PDF the preview shows do not change',
    },
    atomic: 'before',
    why: 'it sends an email, its steps commit around the transport (D165)',
  },
  {
    preview: 'dispatch_preview',
    commit: 'send_dunning_run',
    fields: { runId: 'runId' },
    fixed: { documentKind: 'dunning_run' },
    commitOnly: { confirmed: CONFIRMED_WHY },
    atomic: 'before',
    why: 'it sends emails, its steps commit around the transport (D165)',
  },
];

/**
 * THE PREVIEWS LEFT OUT, each with its reason. The guard test fails on a preview verb that is in neither list,
 * so a new preview is a conscious decision in a reviewed diff.
 */
export const PREVIEW_EXCLUDED: Readonly<Record<string, string>> = {
  vat_preview: 'no commit twin: a calculator for one line; post_entry computes the tax itself',
  // D243 R03: not yet paired (open point in the build status): post_cash_takings recomputes the same split from its own input.
  preview_cash_takings: 'post_cash_takings recomputes net and tax per rate and the tender check from its own input in the same run; the preview is the form\'s live arithmetic, so the commit books exactly what its input says',
  issue_preview: 'its commit issue_invoice takes only the draft and has its own guard: expectVersion refuses the issue of a draft changed since it was looked at. The number and the day are those of the issue, so a digest over them would refuse every issue on a later day or after another invoice',
  tax_provision_preview: 'no commit takes its input: provision_create carries the amount itself, so what is booked is what the caller passes',
  preview_document_template: 'no commit twin: renders a saved template against a sample; no write takes its input',
  settlement_review: 'the commit already has its own digest: reviewSha256 with expectReviewSha256 on import_settlement and pull_settlement (A42)',
  inventory_writedown_takeover_preview: 'the commit already has its own digest, and it is required: inventory_writedown_takeover repeats `seen` and works it out again in its own transaction, refusing takeover_changed (J06 §11.12)',
  shop_push_preview: 'the commit already has its own digest: shop_push repeats previewSha256 as expectPreviewSha256 and recomputes the same preview in its own run, refusing preview_stale (P00, D229)',
  review_status: 'a read-only report (review coverage of a period)',
  review_checks: 'a read-only report (the entries of a period with what to look at)',
  reports_preview: 'a read-only report (the report builder live preview)',
  review_bank_txn: 'a write, not a preview: it flags one bank line for a person',
  payroll_run_review: 'a write, not a preview: it marks the stored calculation of a draft as reviewed (Lohn L4); payroll_run_release takes that very calculation by its id and refuses run_not_reviewed after any newer one',
  preview_feedback: 'no digest can hold: the report it renders carries the moment it is written, and prepare_feedback writes a file outside the book and sends nothing (TILL cannot send)',
  files_pending_preview: 'no commit twin: reads a Beleg of a pending Vorschlag; the approval pins the Vorschlag itself (D165)',
  billing_unbilled_preview: 'its commit billing_generate_invoice stops at an invoice DRAFT (P8) the person reviews before issue_invoice, and the preview lists the whole unbilled pile, not the selected timeEntryIds',
  asset_depreciation_preview: 'its commit asset_depreciation_run_create stores a DRAFT run, which is itself the reviewed artefact; asset_depreciation_run_post posts that stored run by id',
  asset_depreciation_run_preview: 'the commit already has its own digest: asset_depreciation_run_create takes the preview\'s selectionHash as expectedSelectionHash and recomputes the same plan in its own run, refusing run_changed (H04 US-H04.16)',
  compose_entry: 'its commits (post_entry, book_bank_line) carry what they book: plain lines are booked exactly as passed and shown line by line on a Vorschlag; a template is pinned by its id (an edited Vorlage gets a new id, the old one is refused rule_not_found), and its lines are built again at posting from the book as it then is, which the Vorschlag shows before a person approves',
  project_import_preview: 'its commit project_import_commit takes expectPreviewSha256 of this exact CSV and refuses preview_stale itself, and re-runs every line through project_create or create_item (D239 pj-io-import-projects)',
  time_import_preview: 'its commit time_import_commit takes expectPreviewSha256 of this exact CSV and refuses preview_stale itself, and re-runs every line through the time_log path (rates, settings, locks)',
  items_import_preview: 'its commit items_import_commit takes the stored preview by previewId and re-checks every matched item itself, refusing stale_preview per row (D00 S6)',
  preview_recurring_invoice: 'no commit takes its input: run_due_recurring runs every due Serie on the book\'s day (time.zone) through the same decisions and drafts what the stored schedule says at that moment (an unnumbered draft unless autoIssue), so a digest of one schedule\'s next run has no call to bind',
  approval_route_preview: 'no commit takes its input: «Weg zeigen» (A44 FR2.19, US-A44.57) reads the route of a document or of typed values; a decision binds the document itself through its own fingerprint (expectedFingerprint, A44 §4.1 and US-A44 FR6.05), never a digest of this read',
  inventory_valuation_preview: 'its commit inventory_valuation_create stores a DRAFT run, which is itself the reviewed artefact; inventory_valuation_post posts it by id and refuses stale_draft on its own',
};

/**
 * Top-level keys of a paired preview's answer that are a clock reading or a generated id, never what the commit
 * does. Empty today: the guard test previews every pair twice and an hour apart and finds none. A preview that
 * gains one names it here.
 */
export const PREVIEW_VOLATILE: Readonly<Record<string, readonly string[]>> = {
  // US-A14.25: where missing money MAY be. Another customer's receipt changes it and changes nothing about this payment.
  // The day an invoice is due: more time given meanwhile (US-A16.22) changes nothing about what this payment books.
  preview_payment: ['warnings.likely', 'rows.dueDate'],
};

/**
 * A preview's `error` that only says a commit-only field does not fit. The digest reads it as no error, on both sides: the
 * commit's recompute does not carry the field, and the commit judges it itself. What the error is about stays covered, here
 * the earlier payments, which stand in `warnings`.
 */
const PREVIEW_GUARD_ERRORS: Readonly<Record<string, readonly string[]>> = {
  preview_payment: ['duplicate_payments_changed'],
};

/** The verbs that name a preview: the population the guard test holds to the two lists above. */
export function looksLikePreview(name: string): boolean {
  // `compose_*` turns input into the exact lines a write books (critic, 20.11.2026: compose_entry was missed).
  return /preview/.test(name) || /(^|_)review(_|$)/.test(name) || /^compose_/.test(name);
}

/** The pair whose commit is `commit`, or undefined. */
export function pairForCommit(commit: string): PreviewPair | undefined {
  return PREVIEW_PAIRS.find((p) => p.commit === commit);
}

/** The commits a preview pairs with (empty for an unpaired verb). */
export function commitsForPreview(preview: string): string[] {
  return PREVIEW_PAIRS.filter((p) => p.preview === preview).map((p) => p.commit);
}

/** JSON with every object's keys sorted and undefined members dropped (the `outcomeDigestOf` canonical form). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** A list entry less the parts named `<list>.<field>` in `PREVIEW_VOLATILE`. */
function without(item: unknown, list: string, drop: ReadonlySet<string>): unknown {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
  return Object.fromEntries(Object.entries(item).filter(([f]) => !drop.has(`${list}.${f}`)));
}

/**
 * The digest of a preview's ok answer: what the commit would do (the answer, less `ok`, the digest itself, the
 * folded echo and the clock), the folded commit fields' values (`folded`, undefined ones dropped), and the
 * preview's own INPUT as far as a commit maps it (`asked`, `askedOf`). Critic of 20.11.2026 (F1): an answer does
 * not echo every input (a date, a reference, a reason), so a digest of the answer alone let such a field change
 * between preview and commit; the input is part of what was shown, so it is part of the digest.
 */
export function previewDigest(
  preview: string,
  answer: Readonly<Record<string, unknown>>,
  folded: Readonly<Record<string, unknown>> = {},
  asked: Readonly<Record<string, unknown>> = {},
): string {
  const drop = new Set(['ok', 'previewSha256', 'commitFields', ...(PREVIEW_VOLATILE[preview] ?? [])]);
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(answer)) if (!drop.has(k)) body[k] = Array.isArray(v) ? v.map((item: unknown) => without(item, k, drop)) : v;
  const code = (body.error as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string' && (PREVIEW_GUARD_ERRORS[preview] ?? []).includes(code)) body.error = null;
  return createHash('sha256').update(canonicalJson({ v: 2, preview, body, commitFields: folded, asked })).digest('hex');
}

/** The preview fields some commit maps to (its `fields` targets and `fixed` keys): the input a digest covers. */
export function mappedPreviewFields(preview: string): Set<string> {
  const out = new Set<string>();
  for (const p of PREVIEW_PAIRS) {
    if (p.preview !== preview) continue;
    for (const to of Object.values(p.fields)) out.add(to);
    for (const k of Object.keys(p.fixed ?? {})) out.add(k);
  }
  return out;
}

/**
 * The preview input a digest covers: the mapped fields of `input`, account numbers resolved to ids exactly as
 * the verb resolves them (`normalizeAccountRefs`), so a preview called with a number and a commit called with
 * (or resolved to) the id digest alike.
 */
export function askedOf(ctx: WorkspaceContext, preview: ActionDef, input: ActionInput): Record<string, unknown> {
  const fields = mappedPreviewFields(preview.name);
  const picked: ActionInput = {};
  // A null names nothing: it digests like an absent field on either side (critic r2: `reference: null`).
  for (const f of fields) if (input[f] !== undefined && input[f] !== null) picked[f] = input[f];
  const normalized = normalizeAccountRefs(ctx, preview.inputSchema, picked);
  return normalized.ok ? normalized.input : picked;
}

/**
 * What a preview SHOWS for the commit fields it was given, applied to the answer before it is digested, on both
 * sides. Critic (F3): `dispatch_preview` named the contact's address while `send_invoice { email }` mailed
 * another one; the recipient a person reads is now the one the mail goes to.
 */
const SHOW_FOLDED: Readonly<Record<string, (answer: Record<string, unknown>, given: Readonly<Record<string, unknown>>) => Record<string, unknown>>> = {
  dispatch_preview: (answer, given) =>
    typeof given.email !== 'string' || !Array.isArray(answer.messages)
      ? answer
      : { ...answer, messages: answer.messages.map((m) => (m !== null && typeof m === 'object' ? { ...(m as Record<string, unknown>), recipient: given.email } : m)) },
};

/** The unwithheld recompute of a preview that can answer `withheld`; its result is only ever digested. */
const COMMIT_RECOMPUTE: Readonly<Record<string, (ctx: WorkspaceContext, input: ActionInput) => Result>> = {
  dispatch_preview: (ctx, input) => dispatchPreviewForCommit(ctx, input as unknown as DispatchPreviewInput),
};

/** Whether this answer held the preview back from its caller. */
function heldBack(preview: string, answer: Result): boolean {
  return COMMIT_RECOMPUTE[preview] !== undefined && answer.ok && (answer as Record<string, unknown>).withheld !== undefined;
}

/** The installed preview verbs, by name (set once by `installPreviewDigests`). */
const PREVIEW_DEFS = new Map<string, ActionDef>();

function previewDef(pair: PreviewPair): ActionDef {
  const def = PREVIEW_DEFS.get(pair.preview);
  if (def === undefined) throw new Error(`preview-digest: ${pair.preview} is not installed`);
  return def;
}

/** The answer as the preview shows it, given the folded commit fields (`SHOW_FOLDED`). */
export function shownAnswer(preview: string, answer: Record<string, unknown>, given: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const show = SHOW_FOLDED[preview];
  return show === undefined ? answer : show(answer, given);
}

/** The preview's engine input for a commit call: the mapped fields and the fixed ones (never a folded field). */
export function previewInputFor(pair: PreviewPair, input: ActionInput): ActionInput {
  const out: ActionInput = { workspaceId: input.workspaceId };
  for (const [from, to] of Object.entries(pair.fields)) if (input[from] !== undefined) out[to] = input[from];
  for (const [k, v] of Object.entries(pair.fixed ?? {})) out[k] = v;
  return out;
}

/** The whole preview call that matches a commit call: its engine input plus the commit's folded fields. */
export function previewCallFor(pair: PreviewPair, input: ActionInput): ActionInput {
  return { ...previewInputFor(pair, input), ...pickFolded(input, pair.folded ?? []) };
}

/** The folded fields a preview accepts: every folded field of every commit it pairs with. */
export function foldedFieldsOf(preview: string): string[] {
  return [...new Set(PREVIEW_PAIRS.filter((p) => p.preview === preview).flatMap((p) => p.folded ?? []))];
}

/** The given values of `fields` in `input` (undefined ones left out). */
export function pickFolded(input: ActionInput, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) if (input[f] !== undefined) out[f] = input[f];
  return out;
}

/** What the install needs from the registry, handed over so this module imports none of it at load. */
export interface PreviewDigestWiring {
  /** The wired context a ctx verb gets (`wiredContext`). */
  contextFor(deps: ApiDeps, workspaceId: string): WorkspaceContext;
  /** Whether an action's dispatch calls `aroundCommit` (`dispatchRunsAroundCommit`). */
  runsAroundCommit(a: ActionDef): boolean;
}

/**
 * Wire every pair into `actions`, once, at load: the preview answers `previewSha256`, the commit declares
 * `expectPreviewSha256` and checks it around its own call and before a draft is queued, and both summaries say
 * so. THROWS on a table that names no registered verb, a preview that is not a read, a commit that is not a
 * write, a commit whose dispatch would not run the hook, or a verb with an awaiting twin (`runAsync`) that would
 * go around it: a pairing that cannot hold is refused at start-up, never shipped.
 */
export function installPreviewDigests(actions: readonly ActionDef[], wiring: PreviewDigestWiring): void {
  const byName = new Map(actions.map((a) => [a.name, a]));
  const problems: string[] = [];
  const commits = new Set<string>();
  for (const p of PREVIEW_PAIRS) {
    const preview = byName.get(p.preview);
    const commit = byName.get(p.commit);
    if (preview === undefined || preview.kind !== 'read') problems.push(`${p.preview}: not a registered read`);
    if (commit === undefined || commit.kind !== 'write') problems.push(`${p.commit}: not a registered write`);
    if (commit !== undefined && !wiring.runsAroundCommit(commit)) problems.push(`${p.commit}: its dispatch does not run aroundCommit (not a ctxAction)`);
    if (preview?.runAsync !== undefined || commit?.runAsync !== undefined) problems.push(`${p.preview} / ${p.commit}: an awaiting twin would go around the digest`);
    if (commits.has(p.commit)) problems.push(`${p.commit}: paired twice`);
    commits.add(p.commit);
    if (p.atomic === 'before' && (p.why === undefined || p.why.length === 0)) problems.push(`${p.commit}: atomic before needs its why`);
    if (PREVIEW_EXCLUDED[p.preview] !== undefined) problems.push(`${p.preview}: both paired and excluded`);
    for (const f of p.folded ?? []) {
      if (commit !== undefined && !(f in commit.inputSchema.properties)) problems.push(`${p.commit}: folds ${f}, which it does not take`);
      if (preview !== undefined && f in preview.inputSchema.properties) problems.push(`${p.preview}: already takes ${f}; map it instead of folding it`);
      if (f in p.fields || f in p.commitOnly) problems.push(`${p.commit}: ${f} is folded and also mapped or commit-only`);
    }
  }
  for (const name of Object.keys(PREVIEW_EXCLUDED)) if (!byName.has(name)) problems.push(`${name}: excluded but not a registered verb`);
  if (problems.length > 0) throw new Error(`The preview-digest table is inconsistent with the registry (D213, R13):\n  ${problems.join('\n  ')}`);

  // The previews answer their digest. The ORIGINAL run is kept for the recompute, so the check digests exactly
  // what the preview answers to anyone.
  const rawPreview = new Map<string, ActionDef['run']>();
  for (const name of new Set(PREVIEW_PAIRS.map((p) => p.preview))) {
    const def = byName.get(name) as ActionDef;
    const raw = def.run;
    rawPreview.set(name, raw);
    PREVIEW_DEFS.set(name, def);
    // The folded commit fields: accepted under the commit's own schema, kept from the preview's engine, shown
    // back under `commitFields`, and folded into the digest.
    const folded = foldedFieldsOf(name);
    const extra: Record<string, unknown> = {};
    for (const f of folded) {
      const twin = PREVIEW_PAIRS.find((p) => p.preview === name && (p.folded ?? []).includes(f)) as PreviewPair;
      const schema = (byName.get(twin.commit) as ActionDef).inputSchema.properties[f] as Record<string, unknown>;
      extra[f] = { ...schema, description: `The ${f} you will pass to ${twin.commit}: shown back under commitFields and folded into previewSha256.` };
    }
    if (folded.length > 0) def.inputSchema.properties = { ...def.inputSchema.properties, ...extra };
    def.run = (deps, input) => {
      const given = pickFolded(input, folded);
      const engineInput: ActionInput = { ...input };
      for (const f of folded) delete engineInput[f];
      const answer = raw(deps, engineInput);
      if (!answer.ok || heldBack(name, answer)) return answer;
      const echo = Object.keys(given).length > 0 ? { commitFields: given } : {};
      const shown = shownAnswer(name, answer as Record<string, unknown>, given);
      const ws = typeof input.workspaceId === 'string' ? input.workspaceId : '';
      const asked = askedOf(wiring.contextFor(deps, ws), def, engineInput);
      return { ...shown, ...echo, previewSha256: previewDigest(name, shown, given, asked) } as unknown as typeof answer;
    };
    const twins = commitsForPreview(name).join(' or ');
    def.summary = `${def.summary} Answers previewSha256 (D213): pass it as expectPreviewSha256 to ${twins} with the same input, which refuses preview_stale, writing nothing, when what it would do differs from this preview.`;
  }

  for (const pair of PREVIEW_PAIRS) {
    const def = byName.get(pair.commit) as ActionDef;
    const raw = rawPreview.get(pair.preview) as ActionDef['run'];
    const check = (deps: ApiDeps, input: ActionInput): Result | undefined => digestRefusal(deps, pair, raw, input, wiring);
    def.inputSchema.properties = {
      ...def.inputSchema.properties,
      expectPreviewSha256: { type: 'string', description: `The previewSha256 ${pair.preview} answered for the same input.` },
    };
    def.summary = `${def.summary} expectPreviewSha256 (the previewSha256 of ${pair.preview} for the same input, D213) refuses preview_stale, writing nothing, when what this call would do differs from that preview; agent.require_preview_digest on requires it of an agent.`;
    def.aroundCommit = (deps, input, proceed) => {
      // No digest: only the agent rule can refuse, and nothing is recomputed, so the call runs exactly as before.
      if (input.expectPreviewSha256 === undefined) return check(deps, input) ?? proceed();
      if (pair.atomic === 'before') return check(deps, input) ?? proceed();
      // One transaction around the recompute and the act: the act's own transactions nest as savepoints, and no
      // other writer commits between the check and the write. A refusal here wrote nothing.
      return deps.store.tx(() => check(deps, input) ?? proceed());
    };
    const prior = def.prepareDraft;
    // A resend under a key a live Vorschlag already holds answers that Vorschlag (the governed seam's replay),
    // never a draft-time refusal: the approval re-checks the digest anyway (critic, 20.11.2026, F6).
    def.prepareDraft = (deps, ctx, input) => (draftHoldsKey(ctx, pair.commit, input.idempotencyKey) ? undefined : check(deps, input)) ?? prior?.(deps, ctx, input);
  }
}

/** The check itself: the agent rule when no digest is given, else the recompute. Undefined lets the call on. */
function digestRefusal(
  deps: ApiDeps,
  pair: PreviewPair,
  rawPreview: ActionDef['run'],
  input: ActionInput,
  wiring: PreviewDigestWiring,
): Result | undefined {
  const expected = input.expectPreviewSha256;
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId : '';
  if (expected === undefined) return requiredRefusal(deps, pair, workspaceId, wiring);
  if (keySpent(deps, pair.commit, workspaceId, input.idempotencyKey)) return undefined;
  const previewInput = previewInputFor(pair, input);
  const seen = rawPreview(deps, previewInput);
  const full = COMMIT_RECOMPUTE[pair.preview];
  const recomputed = full !== undefined && heldBack(pair.preview, seen) ? full(wiring.contextFor(deps, workspaceId), previewInput) : seen;
  const stale = (extra: Record<string, unknown>): Result =>
    err(PREVIEW_STALE, {
      preview: pair.preview,
      commit: pair.commit,
      reason: 'what this call would do differs from the preview you passed (the book or the input changed since, or a field was passed on one side and left out on the other): preview it again with exactly the fields you pass here and show the person',
      hint: `call ${pair.preview} again with the same input and pass its previewSha256 as expectPreviewSha256`,
      ...extra,
    });
  if (!recomputed.ok) return stale({ previewError: recomputed.error });
  const given = pickFolded(input, pair.folded ?? []);
  const asked = askedOf(wiring.contextFor(deps, workspaceId), previewDef(pair), previewInput);
  if (previewDigest(pair.preview, shownAnswer(pair.preview, recomputed as Record<string, unknown>, given), given, asked) !== expected) return stale({});
  return undefined;
}

/** The agent rule (setting `agent.require_preview_digest`): a governed seat without a digest, on `on`. */
function requiredRefusal(deps: ApiDeps, pair: PreviewPair, workspaceId: string, wiring: PreviewDigestWiring): Result | undefined {
  if (workspaceId.length === 0) return undefined;
  if (!isGovernedSeat(deps.store, deps.actor)) return undefined;
  const ctx = wiring.contextFor(deps, workspaceId);
  // Read only for a member: a stranger meets the default (off), so the answer tells it nothing about the book.
  if (notOwnSeat(ctx) !== undefined) return undefined;
  let mode: string;
  try {
    mode = getSetting<string>(ctx, REQUIRE_PREVIEW_DIGEST_SETTING);
  } catch {
    return undefined;
  }
  if (mode !== 'on') return undefined;
  return err('invalid_input', {
    field: 'expectPreviewSha256',
    reason: 'preview_digest_required',
    preview: pair.preview,
    hint: `call ${pair.preview} with the same input first, show the person what it answers, and pass its previewSha256 as expectPreviewSha256`,
  });
}

/** Whether a live Vorschlag of `verb` already holds this key (a resend answers it). */
function draftHoldsKey(ctx: WorkspaceContext, verb: string, key: unknown): boolean {
  if (typeof key !== 'string' || key.length === 0) return false;
  return ctx.store.db
    .prepare("SELECT 1 AS p FROM agent_action WHERE workspace_id = ? AND action_tool = ? AND idempotency_key = ? AND status <> 'stale'")
    .get(ctx.workspaceId, verb, key) !== undefined;
}

/** Whether the commit already spent this key (a replay answers its first outcome, unchecked). */
function keySpent(deps: ApiDeps, commit: string, workspaceId: string, key: unknown): boolean {
  if (typeof key !== 'string' || key.length === 0 || workspaceId.length === 0) return false;
  const store = deps.store;
  const scope = typeof store.idempotencyScope === 'function' ? store.idempotencyScope(commit) : commit;
  return store.recordedIdempotencyArgs(workspaceId, scope, key) !== undefined;
}

/** `same('a', 'b')` maps each field to its own name. */
function same(...names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((n) => [n, n]));
}
