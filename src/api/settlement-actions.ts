/**
 * D185, the settlement socket: `import_settlement` and the owner's booking template, defined here and
 * spread into `ACTIONS` as ONE line (the `camtActions` / `fxActions` precedent), so several agents appending
 * to the append-only registry at once collide over a line rather than a block. The helpers arrive as a
 * parameter to keep the module graph acyclic.
 */

import { payoutChoiceProposal } from '../core/banking/index.js';
import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import { localStudioUrl } from './approval-pointer.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';
import {
  importSettlement,
  prevalidateImportSettlement,
  setSettlementTemplate,
  settlementClearingOffers,
  settlementClearingQuestion,
  prevalidateSetSettlementTemplate,
  getSettlementTemplate,
  setSettlementSource,
  prevalidateSetSettlementSource,
  getSettlementSource,
  pullSettlement,
  prevalidatePullSettlement,
  settlementPayoutForBankLine,
  bookSettlementPayout,
  prevalidateBookSettlementPayout,
  settlementOpenPayouts,
  resolveSettlementEvent,
  prevalidateResolveSettlementEvent,
  setSettlementEventIgnored,
  stateSettlementReading,
  answerSettlementRows,
  settlementReadings,
  prevalidateStateSettlementReading,
  prevalidateAnswerSettlementRows,
  answerSettlementSale,
  stateSettlementNumbers,
  settlementSaleQuestions,
  prevalidateAnswerSettlementSale,
  prevalidateStateSettlementNumbers,
  NUMBERS_ANSWERS,
  PAIR_ANSWERS,
  prevalidateStateSettlementPair,
  bookSettlementSales,
  prevalidateBookSettlementSales,
  settlementPairQuestions,
  stateSettlementPair,
  SALE_ANSWERS,
  READING_ANSWERS,
  prevalidateSetSettlementEventIgnored,
  settlementReview,
  settlementFromTable,
  setSettlementTableMapping,
  prevalidateSetSettlementTableMapping,
  getSettlementTableMapping,
  turnoverSummary,
  settlementPeriods,
  TURNOVER_COMPARE,
  TURNOVER_MAX_DAYS,
  TURNOVER_TOP_MAX,
  TURNOVER_FIGURES,
  TURNOVER_ENTRIES_MAX,
  turnoverEntriesOf,
  TABLE_COLUMN_FIELDS,
  TABLE_VAT_MODES,
  TABLE_DATE_FORMATS,
} from '../core/settlement/index.js';

import { SETTLEMENT_KINDS } from '../core/settlement/index.js';
// N01 US-N01.1: an account field takes an id or its number, resolved at the registry input boundary.
import { ACCOUNT_REF, READ_BACK } from './input-boundary.js';

export interface SettlementActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    // The registry passes `deps` third (`registry.ts` ctxAction); only the paste link's address reads it.
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** D158/D178: attach a verb's pure pre-draft validation (`ActionDef.prevalidate`). */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
}

/**
 * D213 R2: the full URL of a paste link, on THIS computer's Studio host (the approval pointer's lookup), added
 * to a `needs_secret` answer or a person's `needsSecret`. Without a Studio serving this ledger the URL stays
 * null and the hint says to start one. The engine answers the path; only this layer knows the host.
 */
export function withPasteUrl(deps: ApiDeps, result: Result): Result {
  const r = result as unknown as Record<string, unknown>;
  const holder = r['ok'] === false ? r : (r['needsSecret'] as Record<string, unknown> | undefined);
  if (holder === undefined || holder === null || (r['ok'] === false && r['error'] !== 'needs_secret')) return result;
  const pasteAt = holder['pasteAt'] as Record<string, unknown> | null | undefined;
  if (pasteAt === null || pasteAt === undefined || typeof pasteAt['path'] !== 'string') return result;
  const name = (deps.store.db as unknown as { name?: unknown }).name;
  const located = localStudioUrl({ supportDir: deps.supportDir, ownDbPath: typeof name === 'string' ? name : null });
  const url = located.url !== null && located.sameLedger !== false ? `${located.url}${pasteAt['path']}` : null;
  const ref = holder['feedTokenRef'];
  const hint =
    url === null
      ? `No Studio serves this ledger on this computer: start one with \`till up\`, then ask again for a paste link. The token is then pasted there, never in this conversation.`
      : `Ask the owner to open ${url} in a browser on this computer and paste the token there (it works once, until ${String(pasteAt['expiresAt'])}). It goes into the Keychain; it never passes through this conversation. Afterwards it is found under feedTokenRef ${String(ref)}. A client with MCP URL-mode elicitation could show this link natively.`;
  const filled = { ...holder, pasteAt: { ...pasteAt, url, hint }, elicitation: { ...(holder['elicitation'] as Record<string, unknown>), url, message: hint } };
  return (r['ok'] === false ? filled : { ...r, needsSecret: filled }) as unknown as Result;
}

export function settlementActions(h: SettlementActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR } = h;
  const as = <T>(input: ActionInput): T => input as unknown as T;

  /** One kind's rule in a template. */
  const KIND_RULE = {
    type: 'object',
    properties: { action: { type: 'string', enum: ['book', 'skip', 'attention'] }, accountId: ACCOUNT_REF, taxCode: STR, accountNumber: READ_BACK },
    required: ['action'],
  } as const;
  /** A42 §18: the clearing accounts of a source, each with its first day. */
  const CLEARING_DAYS = { type: 'array', items: { type: 'object', properties: { accountId: ACCOUNT_REF, from: { type: ['string', 'null'] } }, required: ['accountId'], additionalProperties: false } } as const;
  const KINDS = {
    type: 'object',
    properties: {
      sale: KIND_RULE,
      refund: KIND_RULE,
      processing_fee: KIND_RULE,
      service_fee: KIND_RULE,
      third_party_payout: KIND_RULE,
      third_party_payout_reversal: KIND_RULE,
      reserve: KIND_RULE,
      bank_payout: KIND_RULE,
      bank_payout_summary: KIND_RULE,
      other: KIND_RULE,
    },
  } as const;
  const ATTACHMENT = {
    type: 'object',
    properties: { fileName: STR, contentBase64: STR, documentNumber: STR },
    required: ['fileName', 'contentBase64', 'documentNumber'],
  } as const;

  /** A43 §2, the column mapping of a settlement table. */
  const KIND_ENUM = { type: 'string', enum: [...SETTLEMENT_KINDS] } as const;
  const TABLE_MAPPING = {
    type: 'object',
    properties: {
      // `id` names one header, or several composed into one id.
      columns: { type: 'object', properties: Object.fromEntries(TABLE_COLUMN_FIELDS.map((f) => [f, f === 'id' ? { anyOf: [{ type: 'string' }, { type: 'array', items: STR }] } : STR])) },
      kindMap: { type: 'object', additionalProperties: KIND_ENUM },
      kindDefault: { type: 'object', properties: { positive: KIND_ENUM, negative: KIND_ENUM } },
      vat: { type: 'object', properties: { mode: { type: 'string', enum: [...TABLE_VAT_MODES] }, fees: { type: 'string', enum: ['none', 'from_template'] } } },
      dateFormat: { type: 'string', enum: [...TABLE_DATE_FORMATS] },
      decimalSeparator: { type: 'string', enum: ['.', ','] },
      feeSign: { type: 'string', enum: ['deducted', 'signed'] },
      amountSign: { type: 'string', enum: ['as_stated', 'by_kind'] },
      idDayPrecision: { type: 'string', enum: ['day', 'second'] },
      delimiter: { type: 'string', enum: ['semicolon', 'comma', 'tab'] },
      encoding: { type: 'string', enum: ['utf-8', 'windows-1252'] },
      headerRow: { type: 'integer' },
      // D206: a person confirms the export lists whole days (the whole-day mode, without an id).
      wholeDays: { type: 'boolean' },
      // Answered back by settlement_from_table; a caller's value is ignored (the engine stamps its own scheme).
      idScheme: { type: 'integer' },
    },
    required: ['columns'],
  } as const;

  return [
    withPrevalidate(
      ctxAction(
        'import_settlement',
        'write:correctable:books',
        "Book a till-settlement/v1 file: the money that moved through a payment processor's or a marketplace's balance (sales, refunds, fees, payouts to third parties and their reversals, reserves, bank payouts), event by event, through the owner's booking template for the file's source (set_settlement_template; the file's own clearingAccount and vat.code are labels TILL never books by). Send the file as settlement (the JSON object) or content (its text, at most 10 MB). Each event of a kind the template books becomes ONE balanced entry dated its day, source import: the clearing account carries amount (positive = Soll), the template's contra account carries -net with the template's tax code, and the VAT account (2200 for an output code, 1170/1171 for input) carries -vat.amount, so the MWST-Abrechnung shows the file's exact VAT and base. The stated VAT must be what the code gives on the net or on the gross (one round, to the Rappen), else that event refuses vat_not_exact; VAT on a kind booked without a tax code refuses vat_unmapped. An event with vat null under an INPUT code books its gross as the net with no VAT line (the file states zero input VAT, for example a payout to a seller who is not VAT-registered); under an output code it still refuses vat_not_exact. The entry text is the description (settlement.entry_text_payer = name adds the counterparty; the default omit keeps it with the event only; entries of a payout booked with its parts never name it); the document number is the entry's ref; the external refs are kept with the event. One source read in two ways (a feed and a table, or two id columns) is one door per day: an event of a second reading waits (skipped, reading_waits) until state_settlement_reading says which days it counts for, and on a day it does not count for it stands outside the books (skipped, reading_outside), under settlement.same_event_again hold (the default; book books each). An outcome's id is the one the books use; sourceId is the document's, where they differ. Idempotent on the external id (workspace + source.system + source.processor + event id): an event booked before is already_imported and books nothing (when a PDF for it then fails to link, the outcome carries code attachment_failed and the cause, and the entry stays as it is); the same id with other kind, day, currency, amount, net or VAT refuses event_amended naming each change, and the posted entry is never edited (correct it with reverse_entry). An event into a locked or closed period refuses period_locked on its own; a malformed event refuses on its own (missing_id, duplicate_id, invalid_day, currency_mismatch, unknown_kind, invalid_amount for more than two decimals or a float spelling, amount_mismatch when amount is not net + vat.amount); every other event still books. The whole call refuses, writing nothing, on a schema other than till-settlement/v1 (unsupported_schema), no template for the source (settlement_template_missing), a kind in the file the template does not map (settlement_template_incomplete, naming the kinds), or a template whose accounts or codes no longer pass (settlement_template_invalid), or (A43) table events minted under an id derivation (refs.tableIdRecipe) the source has not booked under and no saved mapping holds (event_id_derivation_changed: a person saves the mapping with confirmIdChange first). attachments [{ fileName, contentBase64, documentNumber }] (PDFs, at most 200 and 25 MB together) are linked as Belege to every entry whose event carries that document.number (needs manage_files); unmatchedAttachments names the rest. D198: an event dated before the source's fromDate (set_settlement_source) is skipped before_from_date; an event of a TEST payment (refs.test, sticky per transaction key chargeId, paymentIntentId, paymentId or transferId, on any document of the source) is skipped test_event under the setting settlement.test_events skip (the default), except a processing_fee or service_fee while settlement.test_fees is book (the default: the processor's fee on a test payment is real money); an event a person marked handled outside the import (resolve_settlement_event handled_outside) is skipped handled_outside; a stored event still answers already_imported or event_amended first (event_amended whenever its figures differ from the booked ones, whatever the template does with the kind now). Every arrival is first compared with the producer's latest stated figures for its id (the first sighting, or the newest restatement): any difference in kind, day, amount, net or VAT is logged event_amended and named in the event's restated list, whatever the template or the override says, so the vat_return check sees it. A document with complete: false refuses whole (settlement_incomplete). Every event is kept as observed, with its flags and an outcome row, for the vat_return check. A third_party_payout, third_party_payout_reversal or processing_fee without a transaction key is named in warnings. The answer: events[] (booked with entryId | already_imported with entryId | skipped with reason template_skip, needs_attention, zero_amount, handled_outside, before_from_date or test_event | refused with code and sentence), the counts, needsAttention (event ids of kinds the template leaves to a person), totals per kind, the file's warnings, and reconciliation { expectedClearingChangeMinor: every event amount in the file, payouts included (the processor balance change), bookedClearingChangeMinor: what the entries of the file's own events put on the clearing account, booked by this call or an earlier one, net of reversing entries, differenceMinor (booked - expected), bankPayoutsMinor: the file's payouts with no entry, notBookedByImportMinor: every other event with no entry (an event booked earlier never counts here, even after its kind is switched to skip), unexplainedMinor: booked + payouts + not booked - expected, 0 when every Rappen is accounted for (else an amended event, a reversal or a changed clearing account) }: once the bank payout lines are booked (a one-leg Buchungsregel bank to clearing account), the residual on the clearing account is the reserve the processor holds. A42: the answer carries reviewSha256, the digest of what this import does (every event's outcome, figures and booked lines); expectReviewSha256 (the reviewSha256 of the settlement_review the person booked from) refuses review_stale, rolling everything back, when the import would now do anything else. D206, whole-day events (ids day:<day>#<n>, minted by settlement_from_table from a table without an id): booked only while settlement.table_event_id is column_else_day and the source's saved mapping, which a person confirmed lists whole days, minted them (else the whole call refuses day_mode_unconfirmed with cause setting, mapping or recipe); inside the import's own transaction each day of them is compared with what the source already holds (every event the import has seen, any door): a new day books, a held day of exactly these whole-day events goes on to the usual idempotency, any other held day refuses every one of its events day_differs, and a day of today or later day_not_over; the first and the last day of the document's whole-day events, when new, follow settlement.table_edge_days (include books them, exclude refuses edge_day_excluded, ask (the default) refuses edge_day_unconfirmed unless confirmEdgeDays, the ISO days a PERSON says are complete, names them; read from the call, never from the document; a governed seat sending it is refused person_decides and the approval never adds it; each day it lets in is audited); the edges are those of the whole file when fileDays { first, last } (a PERSON's input, the first and last day settlement_from_table answered in edgeDays) is given, so a period's part of a file keeps the file's real edges; fileDays must cover the document's whole-day days (else invalid_input), and a governed seat sending it is refused person_decides (its import keeps the document's own edges). refundOverCredit, only when a refund paid out more than the customer had: as the warning of record_payment (booked, the money has left). Each call needs an idempotencyKey; a replay returns the first report.",
        ctxSchema(
          {
            settlement: { type: 'object' },
            content: STR,
            attachments: { type: 'array', items: ATTACHMENT },
            expectReviewSha256: STR,
            confirmEdgeDays: { type: 'array', items: STR },
            fileDays: { type: 'object' },
            idempotencyKey: STR,
          },
          ['idempotencyKey'],
        ),
        (ctx, input) => importSettlement(ctx, as(input)),
      ),
      (ctx, input) => prevalidateImportSettlement(ctx, as(input)),
    ),
    withPrevalidate(
      ctxAction(
        'set_settlement_template',
        'write:reversible:books',
        "Save the booking template of ONE settlement source (system and processor, as a till-settlement/v1 file names them in source; matched trimmed and case-insensitively): clearingAccountId, the Durchlaufkonto the processor balance is booked on (an asset or liability account, id or number), and kinds { <kind>: { action: book, accountId, taxCode (an output, input, zero-rated or exempt code, or null for no VAT) } | { action: skip } | { action: attention } } for the kinds sale, refund, processing_fee, service_fee, third_party_payout, third_party_payout_reversal, reserve, bank_payout, bank_payout_summary, other. A kind not named takes its default: bank_payout and bank_payout_summary skip (the bank import books the payout, bank account against the clearing account), reserve skips (the money stays on the clearing account), other is attention (not booked, named for a person); every other kind stays unmapped, and import_settlement refuses a file that carries an unmapped kind. Saving replaces the template; a save of the template in force is a no-op (changed: false). Every change is kept with the old and new template, who and when. WHEN THE CLEARING ACCOUNT CHANGES and the source was in use, say from which day the new one counts, or it refuses clearing_from_required with lastDay and from (the day after the last booking): clearingFrom, a day or beginning (the new account was meant all along), or clearingDays, the whole list [{ accountId, from }], the first without a day. An event books on the account of its day, a payout with its bank line on the one of the line's day; what is posted stays where it is. The same account with another clearingFrom corrects the last day. A source whose account changed before days were kept refuses clearing_days_required with proposed, the list to send or change. clearingReason: why, kept with the list. Refused too: clearing_days_not_rising, clearing_days_last (the last account is the one of the template), clearing_account_is_bank. Ask settlement_clearing_question first: it says what the change does and what is left on the old account. Refuses invalid_account, account_archived, unknown_tax_code, archived_tax_code or tax_code_unsupported naming the field, and payout_not_turnover when bank_payout or bank_payout_summary is booked to a revenue account (Nettoerlöse, 30xx to 38xx): a payout is never turnover. Books nothing. Idempotent per key.",
        ctxSchema({ system: STR, processor: STR, clearingAccountId: ACCOUNT_REF, kinds: KINDS, clearingFrom: STR, clearingDays: CLEARING_DAYS, clearingReason: STR, idempotencyKey: STR }, ['system', 'processor', 'clearingAccountId', 'idempotencyKey']),
        (ctx, input) => setSettlementTemplate(ctx, as(input)),
      ),
      (ctx, input) => prevalidateSetSettlementTemplate(ctx, as(input)),
    ),
    ctxAction(
      'get_settlement_template',
      'read',
      'The booking template of one settlement source (system and processor), or of every source when neither is given: templates [{ templateId, system, processor, template { clearingAccountId, clearingAccountNumber, kinds { <kind>: { action: book, accountId, accountNumber, taxCode } | { action: skip | attention | unmapped } } }, clearingDays [{ accountId, accountNumber, from }] (which clearing account counts from which day, the first from the beginning), clearingConfirmed (false: the account changed and nobody said from which day, so the current one counts on every day), updatedBy, updatedAt }]. An unknown source answers an empty list. Writes nothing.',
      ctxSchema({ system: STR, processor: STR }),
      (ctx, input) => getSettlementTemplate(ctx, as(input)),
    ),
    ctxAction(
      'settlement_clearing_question',
      'read',
      "Before the clearing account of ONE settlement source (system, processor) changes to clearingAccountId (left out: the one it has), and after: asks (false: never used, so no day has to be said), lastDay (its last standing booking, or the last payout off the account), from (the day after it, what TILL proposes), days and confirmed (the list now; confirmed false: the account changed before and nobody said from which day), then (the list after the change by the proposal, or by clearingFrom or clearingDays when given, as set_settlement_template takes them), closedPeriods [{ period, payoutsMinor, thenMinor }] (locked months and years whose payout figure would be another; no entry and no VAT changes), rules [{ id, label, scope, accountNumber }] (bank rules and Vorlagen that still book against an account given up: change them with set_bank_standard; label null and labelHidden true without the right read_sales), left [{ accountId, accountNumber, accountName, balanceMinor, transfer { date, lines } | null, to? { accountId, accountNumber, accountName, balanceMinor }, why, heldByOther? }]: what stands on an account given up, and the entry that would move it, for post_entry; TILL never books it by itself. transfer is null with why other_source (another source has or had the account; heldByOther true: it has it today and keeps it, by its list), other_bookings (money came onto it that TILL did not book for this source, also a transfer a person booked, or, once a person booked there, a day on which money was taken off ends below 0; a refund or a fee TILL books on a later day may bring it below 0 and is offered, unless its other side is a balance account), other_currency or account_archived. Every account the source ever had stays in left while its balance is not 0, whatever put it there, so a till named once by mistake is there with its own cash; only a bank account leaves left once it is off the list, and the last account of the list is never in left, also where it starts on a later day. WITH NO SOURCE AND NOTHING ELSE it answers instead currency, where (the setting settlement.clearing_left_pendenz: show, book, account or hide) and offers: the entries offered now for every source, each as in left with system and processor. Refuses settlement_template_missing, invalid_account, account_archived, clearing_account_is_bank and what set_settlement_template refuses about the days. Writes nothing.",
      ctxSchema({ system: STR, processor: STR, clearingAccountId: ACCOUNT_REF, clearingFrom: STR, clearingDays: CLEARING_DAYS }),
      (ctx, input) => (Object.entries(input).every(([key, value]) => key === 'workspaceId' || value === undefined || value === null) ? settlementClearingOffers(ctx) : settlementClearingQuestion(ctx, as(input))),
    ),
    // D198, the settlement feed: where a producer's till-settlement/v1 feed is pulled from, and the pull.
    withPrevalidate(
      ctxAction(
        'set_settlement_source',
        'write:reversible:human-only',
        "A PERSON saves where TILL pulls ONE settlement source's till-settlement/v1 feed from (system and processor as the feed names them in source; matched trimmed and case-insensitively): baseUrl (the producer's address, https; http only to localhost; no user, password, query or fragment; TILL asks baseUrl + /api/accounting/till-settlement?from=YYYY-MM-DD&to=YYYY-MM-DD with Authorization: Bearer <token>), fromDate (the first day TILL ever pulls), and optionally feedPath (A43: the path the feed is served under, default /api/accounting/till-settlement; a path only, a query or a fragment refuses invalid_input; omitted keeps the saved path, so any local process that serves the contract is a pull connector). THE TOKEN, one of: feedTokenRef (D213: WHERE the token lives, never the token: keychain:<service>/<account>, op://<vault>/<item>/[<section>/]<field> read with op read, env:<NAME> or dotenv:<absolute path>#<KEY>; each kind is a setting, secrets.allow_keychain and secrets.allow_op on, secrets.allow_env and secrets.allow_dotenv off, else secret_ref_disabled naming it; kept as given and resolved only when the feed is pulled; not a secret, so it may appear in a proposal and a trace), feedToken (a person's seat only: 16 to 512 characters of letters, digits and . _ ~ + / = -, stored in the host's secret store, the macOS Keychain), clearToken: true, or requestSecret: true (a person asks for a one-time paste link: the source is saved and the answer carries needsSecret { feedTokenRef, pasteAt { url, path, expiresAt, hint }, elicitation }). The token is never in the book, a file, a log or an answer; get_settlement_source says only whether one is stored, and names a reference. A token or reference is bound to the full address it was saved for: a save that changes baseUrl or feedPath without a new one drops it (tokenDroppedUrlMoved: true). Saving replaces the source; every change is kept (old and new, who and when, never the token). Books nothing. AN AGENT SEAT: a literal feedToken refuses secret_as_argument (useInstead: feedTokenRef; the value is never echoed or recorded); a feedTokenRef becomes a Vorschlag under the dial post (a person approves it and the save runs as that person, so a reference that is not the paste link's needs the owner; run by the agent seat itself it refuses human_only); with neither, the answer is needs_secret { feedTokenRef, pasteAt { url, expiresAt, hint }, elicitation { mode: url } } and nothing is saved: hand the owner the link (it works once, for secrets.paste_page_minutes, default 10), never ask for the token in chat. Refused also: invalid_input naming the field (the answer never echoes a token), secret_store_unavailable (this host has no secret store), secret_store_failed, paste_page_off (setting secrets.paste_page). Idempotent per key.",
        ctxSchema(
          {
            system: STR,
            processor: STR,
            baseUrl: STR,
            feedPath: STR,
            fromDate: STR,
            feedToken: STR,
            feedTokenRef: STR,
            requestSecret: { type: 'boolean' },
            clearToken: { type: 'boolean' },
            idempotencyKey: STR,
          },
          ['system', 'processor', 'baseUrl', 'fromDate', 'idempotencyKey'],
        ),
        (ctx, input, deps) => withPasteUrl(deps, setSettlementSource(ctx, as(input))),
      ),
      (ctx, input) => prevalidateSetSettlementSource(ctx, as(input)),
    ),
    ctxAction(
      'get_settlement_source',
      'read',
      'The settlement source of one system and processor, or every source when neither is given: sources [{ sourceId, system, processor, baseUrl, fromDate, tokenStored (true or false, never the token; true for a saved reference, which a read never resolves), tokenRef and tokenRefKind (the saved secret reference and its kind, or null; never a value), secretStore, watermark (the last day a successful pull covered, or null), lastPull { pullId, from, to, outcome (ok | incomplete | failed), errorCode, trigger (manual | daily), eventsSeen, eventsNew, amendedSeen, booked, alreadyImported, skipped, refused, actor, at } | null, pullMode, templateSaved, updatedBy, updatedAt }], pullMode (the setting settlement.pull_mode: manual | daily), feedAvailable (this host can reach a feed). Writes nothing.',
      ctxSchema({ system: STR, processor: STR }),
      (ctx, input) => getSettlementSource(ctx, as(input)),
    ),
    withPrevalidate(
      ctxAction(
        'pull_settlement',
        'write:correctable:books',
        "Pull ONE settlement source's till-settlement/v1 feed (set_settlement_source) for a range and book it through import_settlement, unchanged: the same template, the same per-event idempotency on workspace + system + processor + event id (an event booked before is already_imported, so a re-pull books nothing twice), the same refusals per event. from and to (YYYY-MM-DD) default to the watermark less settlement.pull_overlap_days (default 7) (late events and payouts arriving later are fetched again) up to today in Switzerland, never before the source's fromDate; a default range is cut at 366 days (more: true, pull again), a range you give longer than that refuses. Every event of the feed is also kept as observed (the kinds the template skips included, such as bank_payout and reserve) for settlement_payout_for_bank_line and the vat_return findings. The answer: pullId, system, processor, from, to, more, eventsSeen, eventsNew, amendedSeen (events seen before with other figures; the import refuses them event_amended), complete, and import (the full import_settlement answer, which decides about test events, the from-date and the events a person marked handled outside the import, on both doors). A document the producer marks complete: false is never imported: the pull keeps its test flags and payout links only, logs the pull incomplete (it covers no days) and answers ok with complete: false and import: null. Refuses, writing nothing: settlement_source_missing, settlement_template_missing (checked before anything is fetched: nothing is fetched or booked without a saved template), token_missing, feed_transport_missing (this host cannot reach a feed), feed_unreachable, feed_unauthorized (401: save the current token again), feed_bad_request (400: a bad range or more than 366 days), feed_http_error (any other status), feed_schema (not JSON, not till-settlement/v1, or a whole-file refusal of the reader with its cause), feed_source_mismatch (the feed names another system or processor), and every whole-file refusal of import_settlement. A42: expectReviewSha256 (the reviewSha256 of the settlement_review the person booked from) rides into the import, which refuses review_stale when what it would book differs from the review; the whole pull is then rolled back, nothing written. Each call needs an idempotencyKey; a replay returns the first report.",
        ctxSchema({ system: STR, processor: STR, from: STR, to: STR, expectReviewSha256: STR, idempotencyKey: STR }, ['system', 'processor', 'idempotencyKey']),
        (ctx, input) => pullSettlement(ctx, as(input)),
      ),
      (ctx, input) => prevalidatePullSettlement(ctx, as(input)),
    ),
    ctxAction(
      'settlement_payout_for_bank_line',
      'read',
      "Which processor payout ONE bank line (bankTxnId) is, from the settlement feed TILL pulled (pull_settlement), and what it is made of. A line coming in, in the workspace currency, matches every observed bank_payout whose amount is the line's (the feed states a payout negative: money leaving the processor balance) and whose day (its arrival date) lies within 3 days of the line's booking date, of every source whose template books on clearingAccountId (an account id; every source with a template when omitted). Several payouts of one source with the same amount (A42 section 19): a payout a bank line was booked with is that line's alone and is never offered to a second line; for the others TILL pairs lines and payouts in the order of their days and answers ONE payout only where the book is sure (every line of the row has a known payer of the source: the payer of an earlier booked payout or a name in settlement.payout_payers; no free payout is left over in the ten days before; no other decided line of this amount is in reach of an uneven row; as many lines as payouts, or the payouts left over can still arrive; each pair at most 3 days apart), and a PICK where it is not; settlement.equal_payouts = ask always picks among more than one. The answer: bankTxnId, direction (in | out), amountMinor, day, match (none | one | several; propose a booking only on one), answer (fixed: the line was booked with this payout; one: the pairing answers it; pick: a person picks among matches, which then holds every free payout of the row and every payout left over before it, also one more than 3 days away, and can hold a single payout; no_payout: a person said the line is none; none; days: under settlement.book_with_bank_line = transfer_only nothing is paired and matches are by amount and days alone), pickReason (two_sources | setting_ask | row_too_long | payer_unknown | loose_payout | more_lines | payout_overdue | stranger | out_of_reach | pair_across, else null), alike (with one: how many other free payouts the line itself matches; above 0 the proposal waits for a look), matches [{ system, processor, clearingAccountId, payoutEventId, payoutId, day, amountMinor, dayDistance, composition { basis (exact only: refs when the events that state this payoutId explain it to the Rappen, partial when they do not, none when no event states it yet, a payout in transit), events [{ eventId, kind, day, amountMinor, netMinor, vatMinor, feeWaived, test, coachVatRegistered, invoiceNumber, description (the processor's own words for the event, the feed's description as first seen, or null; display only, never booked; an agent gets null and descriptionHidden: true where there are words, because they can name the payer, unless settlement.agent_sees_email is shown), conflict (the event states another payoutId too) }], sumMinor, residualMinor (sum + payout: 0 when the events explain the payout to the Rappen), byKind { <kind>: { events, amountMinor } } } }], nearest day first. With answer no_payout (a person called the line no payout, answer_bank_line_payout) matches is empty and offered lists, in the same shape, the payouts the line would be offered if that answer were taken back. A line going out matches nothing. Refuses not_found for a line of another workspace. Writes nothing.",
      ctxSchema({ bankTxnId: STR, clearingAccountId: ACCOUNT_REF }, ['bankTxnId']),
      (ctx, input) => settlementPayoutForBankLine(ctx, as(input)),
    ),
    // A42 section 19, the chooser: the proposal for a line with the payout a person takes for it.
    ctxAction(
      'settlement_payout_choice',
      'read',
      "The booking proposal for ONE bank line (bankTxnId) with the payout a person takes for it (system, processor, payoutEventId), where several payouts of one source have the line's amount and the book could not place it (list_bank_inbox shows such a line with proposal.refused 'payout_pick' and proposal.reasonParams.pickPayoutEventIds; settlement_payout_for_bank_line names the payouts). Returns { bankTxnId, proposal }: the same payout_breakdown proposal the inbox makes for a line the book can place (target with the legs and the plan digest, certainty always 'check', reasonParams.chosen true), ready for book_bank_line. Read only: the pair is kept when the line is booked. payout_not_this_line for a payout the line is not offered; payout_booking_off under settlement.book_with_bank_line = transfer_only.",
      ctxSchema({ bankTxnId: STR, system: STR, processor: STR, payoutEventId: STR }, ['bankTxnId', 'system', 'processor', 'payoutEventId']),
      (ctx, input) => payoutChoiceProposal(ctx, as(input)),
    ),
    // D212 phase B (D216 W3): a processor payout booked with all its parts. A payout that reaches the bank books
    // with its line (book_bank_line, the proposal payout_breakdown); a payout of 0.00 never does, so its members
    // wait as a Pendenz read here and booked by book_settlement_payout.
    ctxAction(
      'settlement_open_payouts',
      'read',
      "The payouts of 0.00 a processor made (a sale whose fees and transfer used up its whole gross, so nothing reached the bank) whose members the turnover import has not booked: the Pendenzen of D212. Each { system, processor, payoutEventId, payoutId, day, bookedCount, bookedMinor, plan }: plan is what book_settlement_payout would post: mode (settlement.book_with_bank_line), basis and residualMinor of the composition, clearingAccountId, clearingMinor (what stays on the clearing account, debit positive), members [{ eventId, kind, day, amountMinor, netMinor, vatMinor, description (the processor's words for the member, or null; outside planSha256, never booked; an agent gets null and descriptionHidden: true where there are words, because they can name the payer, unless settlement.agent_sees_email is shown), test, outcome (booked | already_imported | handled_outside | ignored | before_from_date | test_event | template_skip | needs_attention | zero_amount | refused), code, entryIndex }] (the import's own decision per member, in its order), entries [{ role (line: the payout day's entry; period: an earlier MWST period's; member: one member under members_via_clearing), date, period, lines [{ account, debit | credit, taxCode, taxAmount }], eventIds }], and planSha256 (pass it to book_settlement_payout). Each member is booked in the MWST period of its own day with the VAT the feed states. Also openEvents [{ system, processor, throughDay, bookedCount, bookedMinor, plan }]: per source, the open events that no bank line will carry (no payout, a payout the feed never showed, or one that paid out money and has no bank line), older than settlement.open_event_grace_days (graceDays, default 7), booked with book_settlement_payout { throughDay }. Empty under settlement.book_with_bank_line = transfer_only. Needs read_books. Writes nothing.",
      ctxSchema({}),
      (ctx) => settlementOpenPayouts(ctx),
    ),
    withPrevalidate(
      ctxAction(
        'book_settlement_payout',
        'write:correctable:books',
        "Book ONE processor payout of 0.00 (system, processor, payoutEventId as the feed states it), or instead the source's OPEN EVENTS that no bank line will carry through throughDay (YYYY-MM-DD, at most today less settlement.open_event_grace_days; later refuses open_events_within_grace; exactly one of payoutEventId and throughDay), with all their parts, the two Pendenzen of settlement_open_payouts: the members the turnover import would book now, each with the lines the source's booking template gives it (the sale gross with the output VAT the feed states, every fee as its own line with its stated input VAT, the transfer, a reversal), dated on the payout day, a member of an earlier MWST period in an entry of its own dated in that period, and one clearing line for what the members leave on the processor balance (a reserve held). Every member it books is marked handled outside the import with the entry that booked it, in the same transaction, so import_settlement and pull_settlement skip it and the vat_return check does not list it missing. planSha256 is the plan you read; a plan that changed since refuses payout_breakdown_changed with the new digest, writing nothing. Refuses: payout_not_found, payout_not_zero (a payout that reaches the bank books with its bank line: book_bank_line with the payout_breakdown proposal), payout_transfer_only (settlement.book_with_bank_line = transfer_only), payout_residual (settlement.payout_residual = block and the members leave a residual), settlement_template_missing, payout_nothing_to_book, period_locked, invalid_input naming the field. Way back: reverse_entry on each entry; a reversed entry's members are back on the import. Idempotent per key: a replay books nothing.",
        ctxSchema({ system: STR, processor: STR, payoutEventId: STR, throughDay: STR, planSha256: STR, idempotencyKey: STR }, ['system', 'processor', 'planSha256', 'idempotencyKey']),
        (ctx, input) => bookSettlementPayout(ctx, as(input)),
      ),
      (ctx, input) => prevalidateBookSettlementPayout(ctx, as(input)),
    ),
    // D198 stateless check S5 and the owner's answer of 12.11.2026: a person answers the TEST TRACK of one
    // settlement event and its transaction, or OVERRIDES the event as handled outside the import (D172 per-call
    // override with an audited reason). A person's decision; D213 R9: an agent seat's call drafts under `post` and
    // a person's approval runs it, or the owner's word (P4a); the agent's own call is refused human_only.
    withPrevalidate(
      ctxAction(
        'resolve_settlement_event',
        'write:reversible:books',
        "A PERSON answers for ONE settlement event TILL observed (system, processor, eventId as the feed states it), with an optional reason (never asked; kept with the answer when given, at most 500 characters; who and when are always kept). The test track: not_test clears the test status of the event and of every observed event sharing one of its transaction keys (chargeId, paymentIntentId, paymentId, transferId; the answer lists them in events; a later document carrying them books them); reopen_test returns them to their flags. The override: handled_outside marks the event handled outside the import (booked by hand, or nothing to book): import_settlement and pull_settlement skip it handled_outside and the vat_return check no longer lists it missing; when the producer restates its figures after the override, the check lists it override_check until a person sets the override again; withdraw_handled takes the override back (the event is listed missing again, and a later import books it). entryId (optional, with handled_outside) links the posted entry a person booked the event with: the event is on the books by it while it stands, the check before filing reads from its lines whether it is turnover, a payment of another source or of an invoice (bookedOtherwise in the answer: the name the check gives it by the answers of today, or null; the link holds either way), and once it is reversed the event is missing again; withdraw_handled with the same entryId takes a wrong link back, of any kind of event. Linked to a bank_payout, the entry stays the payout it was in the figures. Neither track books anything; the latest answer per event decides. An agent seat's call becomes a Vorschlag under the dial post (default ask) that a person approves, or the agent on the owner's word; the agent seat's own call refuses human_only at any dial. Refused: invalid_input naming the field, event_not_observed, override_not_active (withdraw_handled without an active override), booked_with_payout, entry_not_found, entry_reversed, entry_of_another_event, entry_amount (the entry does not move the source's clearing account by the event's amount), entry_not_linked, settlement_template_missing; a refusal writes nothing. Way back: the other answer of the track. Idempotent per key.",
        ctxSchema(
          {
            system: STR,
            processor: STR,
            eventId: STR,
            resolution: { type: 'string', enum: ['not_test', 'reopen_test', 'handled_outside', 'withdraw_handled'] },
            entryId: STR,
            reason: STR,
            idempotencyKey: STR,
          },
          ['system', 'processor', 'eventId', 'resolution', 'idempotencyKey'],
        ),
        (ctx, input) => resolveSettlementEvent(ctx, as(input)),
      ),
      (ctx, input) => prevalidateResolveSettlementEvent(ctx, as(input)),
    ),
    // A42, the Umsatz review (owner, 13.11.2026): the period's settlement events as the import would book them
    // (the real import, rolled back), and the one answer per event, include or ignore.
    ctxAction(
      'settlement_review',
      'read',
      "The Umsatz review: ONE period of a settlement source, each event with who paid and what import_settlement will do with it, BEFORE anything is booked. The document is a file (settlement, the JSON object, or content, its text) or, without one, the source's feed fetched now (the pull's own checks and fetch; nothing is booked). It runs the real import_settlement inside a transaction that is always rolled back, so every status, total and check is what the import does (its test flags, the comparison, the overrides and ignores, the from-date, the template, a locked period, the VAT gate); nothing it wrote survives. Input: system and processor (optional when one source is saved; source_ambiguous otherwise; with no file, none named and no source saved the answer is a calm start, mode none, no rows, nothing to book), from and to (both or neither; default: the period of the setting settlement.review_period, the quarter by default, around a file's first day, or around today for the feed; a file is reviewed by the events dated in the period only). Every event the document states is a row, an event the reader refuses included (status refused, its code; an undated file event shows in every period), and check (b) fails closed on it. The answer: mode (file | feed | none), period, currency (the book's own), yearStart (MM-DD, the first day of its business year), reviewSha256 (book a file with import_settlement and the events of the reviewed period from the same file; book the feed with pull_settlement over the same range and expectReviewSha256, which refuses review_stale when the feed answers other events or an answer or setting moved; a file the same way with import_settlement is the person's own copy), rows [{ eventId, kind, day (the first observed day), amountMinor, netMinor, vatMinor, counterparty { email (refs.counterpartyEmail; masked for an agent seat unless settlement.agent_sees_email is shown), emailMasked, name, document, chargeId }, test, included, inclusion { state ignored | included, source booked | handled_outside | override | test_default | default, reason, actor, at }, status booked (by an earlier import) | to_book | skipped | refused, reason, code, sentence, entryId, vatPostedMinor (the VAT the books carry for it through the period's end, output positive, input negative), toggleable, includeVia (inclusion: set_settlement_event_ignored; not_test: a test event is included with resolve_settlement_event not_test, for its whole transaction), derivation (null when the refs state none; else how the producer derived the event, read from its optional refs and never used to book: derivedFrom, sellerRole, vatRule, vatRatePercent, platformFee { bp, amountMinor, waived, waiverReason new_coach_window | override | unknown }, processingFeeMinor, processingFeeSource, payoutNetMinor, coachPayoutExpectedMinor, selfBill { number, amountMinor, hasVat }, coachTransferMinor, coachPayoutAdjustmentMinor, coachVatRegistered, ids { bookingId, sessionId, liveSessionId, paymentIntentId, chargeId, transferId, payoutId }, stated { ok, diffMinor } (the producer's derivationOk), till (TILL's own re-check: payoutNet - platform fee - processing fee = coach payout expected, and that against the self-bill or the transfer less its clawbacks), ok (false when either verdict is false), refsTrimmed) }], toBook, totals { turnoverNetMinor, outputVat { amountMinor, formLines }, inputVat { amountMinor, formLines }, ignored, test, notBooked: { events, vatMinor } }, checks { payouts { state ok | differs | unknown, payouts [{ eventId, day, amountMinor, basis, restMinor, testRestMinor, skippedRestMinor, openingRestMinor, unexplainedMinor }] }: each payout with an exact composition is explained by the members the books carry (a member the import left off by design, judged by its outcome in this review or, for a member of an earlier period, by the facts the import would apply to it now: a test event, a zero amount, or a kind skipped by default and by the template such as a reserve hold, is reported apart in testRestMinor and skippedRestMinor, and one before the source's from-date in openingRestMinor (the opening balance carries it), never a gap; an ignored, refused or otherwise unbooked member is a gap); a payout whose stated members leave a gap (basis partial) or that no event names (basis none) keeps the state unknown, never ok, with unexplainedMinor, and the document's warnings name the producer's stated causes; vat { state, statedMinor, bookedMinor, differing, outOfScope }: the stated VAT of the included events equals the VAT the books carry }, warnings, unreadable, sources. Needs post (it runs the import, rolled back). An agent seat reviews the feed while agent.review_settlement_feed is on (the default; TILL fetches with the stored token, the agent sees only the review), else it refuses feed_review_person_only. Refuses as the import or the pull would refuse the document (settlement_template_missing, settlement_template_incomplete, settlement_incomplete, unsupported_schema, settlement_source_missing, token_missing, feed_*). Writes nothing.",
      ctxSchema({ system: STR, processor: STR, from: STR, to: STR, settlement: { type: 'object' }, content: STR, confirmEdgeDays: { type: 'array', items: STR }, fileDays: { type: 'object' } }),
      (ctx, input) => settlementReview(ctx, as(input)),
    ),
    withPrevalidate(
      ctxAction(
        'set_settlement_event_ignored',
        'write:reversible:books',
        "The Umsatz review's ONE answer for ONE settlement event (system, processor, eventId as the feed states it; the event need not be imported yet): ignored true keeps it off the books (import_settlement and pull_settlement skip it, reason ignored; the vat_return check counts its VAT under ignored instead of listing it missing, and lists it override_check when the producer restates it later), ignored false includes it again (back to its defaults: a TEST event stays skipped under settlement.test_events skip and is included with resolve_settlement_event not_test). An optional reason (at most 500 characters, never required; who and when are always kept). The latest answer per event decides; each answer is kept (who, when, why) and writes an audit row. Books nothing. An agent proposes and a person decides: an agent seat's call becomes a Vorschlag, and an agent seat executing it is refused person_decides. Refused: event_booked (the import booked it: correct it with a reversing entry), handled_outside_active (withdraw it with resolve_settlement_event withdraw_handled), invalid_input naming the field; a refusal writes nothing. Way back: the other answer. Idempotent per key.",
        ctxSchema(
          { system: STR, processor: STR, eventId: STR, ignored: { type: 'boolean' }, reason: STR, idempotencyKey: STR },
          ['system', 'processor', 'eventId', 'ignored', 'idempotencyKey'],
        ),
        (ctx, input) => setSettlementEventIgnored(ctx, as(input)),
      ),
      (ctx, input) => prevalidateSetSettlementEventIgnored(ctx, as(input)),
    ),
    // A43 §2a: one source read in two ways (a feed and a table, a table under two id columns). What each reading is, is a
    // person's answer; the read tries either act without doing it.
    ctxAction(
      'settlement_readings',
      'read',
      "One settlement source read in two ways: a feed (producer) and a table, or a table under two id columns, each a READING named producer or table:<hash>. TILL cannot know whether an event of one is a sale of the other, so with settlement.same_event_again on hold (the default) nothing of a second reading is booked until somebody says which days it counts for (state_settlement_reading). Input: system and processor (default: every source that has such rows), reading (with one source: its rows too) with state (waiting | outside | seen) and offset, preview { act: state_settlement_reading | answer_settlement_rows, and that act's fields } to see what the act would do or refuse; nothing is written. The answer: sources [{ system, processor, asks (readings that wait for an answer), readings [{ reading, door, idColumns, onBooks { events, amountMinor, from, to }, waiting, outside { events, amountMinor, unseen, months }, counted by month (on the books or on its way there, and toBook of it: answered and not booked), statement { answer, from, to, instead, reason, actor, at } or null, sameAmountBefore (events at the start of its days with the kind and amount of one of the two days before from the other reading: a remark, it decides nothing) }], sharedDays [{ day, sides [{ reading, events, amountMinor }] }] while something waits, toBook { events, amountMinor } (answered, not booked: book_settlement_sales), history }], rows { total, list (200 a page) [{ id, state, kind, day, amountMinor, netMinor, vatMinor, documentNumber, byHand }] } or null, preview (the act's answer or its refusal) or null. Payouts are not counted. Names nobody. withPayout: true when what counts is booked with its payout (settlement.book_with_bank_line is not transfer_only).",
      ctxSchema({ system: STR, processor: STR, reading: STR, state: { type: 'string', enum: ['waiting', 'outside', 'seen'] }, offset: { type: 'integer' },
        // The fields of the act named in `act`, tried and taken back.
        preview: { type: 'object', properties: { act: { type: 'string', enum: ['state_settlement_reading', 'answer_settlement_rows'] }, system: STR, processor: STR, reading: STR, answer: STR, from: STR, to: STR, instead: { type: 'array', items: STR }, ids: { type: 'array', items: STR }, book: { type: 'boolean' }, reason: STR }, required: ['act'] } }),
      (ctx, input) => settlementReadings(ctx, input as Record<string, unknown>),
    ),
    withPrevalidate(
      ctxAction(
        'state_settlement_reading',
        'write:correctable:books',
        "Say which days ONE reading of a settlement source counts for (settlement_readings lists the readings and what waits). answer days: it counts from the day from to the day to (without to: no end), and the readings in instead stop there (default: the one other reading that counts; with several name them, else reading_which). beside: it has sales of its own, so both count every day. never: it was only read to compare; its rows stand outside. withdraw: takes the statement back and sends nothing. The newest statement of a reading holds. In the same act the waiting rows this word makes count go through the import (booked by the template, or with their payout under settlement.book_with_bank_line), and the others stand outside the books. book false: the answer alone, and book_settlement_sales takes the rows in that count now. Refused with nothing written: reading_days_held (a reading has events on the books on days it would no longer count for; held names number and sum by MWST period: choose other days; a row outside them is taken in by itself with answer_settlement_rows), reading_unknown, invalid_input. An agent proposes and a person decides: an agent seat's call becomes a Vorschlag, and one executing it is refused person_decides. The answer: takenIn, sent (= booked + withPayout + refused), booked (entries and payments made), withPayout (its payout books it), refused [{ eventId, day, code }], outside, waiting. toBook [{ system, processor, what (rows | sales | invoices | fees), events, amountMinor }]: what of any source is free or refused by the books and not booked: book_settlement_sales takes a line as what and expect. The word books what it frees when it is said; said again it books nothing. Idempotent per key.",
        ctxSchema(
          { system: STR, processor: STR, reading: STR, answer: { type: 'string', enum: [...READING_ANSWERS] }, from: STR, to: STR, instead: { type: 'array', items: STR }, book: { type: 'boolean' }, reason: STR, idempotencyKey: STR },
          ['system', 'processor', 'reading', 'answer', 'idempotencyKey'],
        ),
        (ctx, input) => stateSettlementReading(ctx, input as Record<string, unknown>),
      ),
      (ctx, input) => prevalidateStateSettlementReading(ctx, input as Record<string, unknown>),
    ),
    withPrevalidate(
      ctxAction(
        'answer_settlement_rows',
        'write:correctable:books',
        "Single rows of a reading that stand OUTSIDE the books (settlement_readings with reading lists them). answer take_in: these ids are missing from the books, so they go through the import although their reading does not count on their day (or does, and they wait for the step); a sale brings its fee along. answer seen: looked at, they stay outside (without ids: the whole list). book false: the answer alone, and book_settlement_sales takes the rows in; until then seen with their ids puts them back. Refused with nothing written: reading_unanswered (rows still wait: say first what the reading is with state_settlement_reading), reading_rows_unknown. An agent proposes and a person decides (person_decides). The answer: rows { events, amountMinor }, sent (= booked + withPayout + refused), booked (entries and payments made), withPayout (its payout books it), refused [{ eventId, day, code }]. toBook [{ system, processor, what (rows | sales | invoices | fees), events, amountMinor }]: what of any source is free or refused by the books and not booked: book_settlement_sales takes a line as what and expect. Idempotent per key.",
        ctxSchema(
          { system: STR, processor: STR, reading: STR, answer: { type: 'string', enum: ['take_in', 'seen'] }, ids: { type: 'array', items: STR }, book: { type: 'boolean' }, reason: STR, idempotencyKey: STR },
          ['system', 'processor', 'reading', 'answer', 'idempotencyKey'],
        ),
        (ctx, input) => answerSettlementRows(ctx, input as Record<string, unknown>),
      ),
      (ctx, input) => prevalidateAnswerSettlementRows(ctx, input as Record<string, unknown>),
    ),
    // A43 §2b: a sale that carries the number of an issued invoice. Whether it pays that invoice is a person's answer.
    ctxAction(
      'settlement_sale_questions',
      'read',
      "Sales and refunds of a settlement source that carry the number of an invoice issued in TILL (an order paid by card, an invoice paid through a payment link). Booking such a sale by the template would count the turnover and its MWST twice, so under settlement.same_event_again hold (the default) it waits (code invoice_waits), alone and in its payout, until somebody says what it is: answer_settlement_sale for single sales, state_settlement_numbers for the whole source. Input: system and processor (default: every source). The answer: sources [{ system, processor, numbers (own_numbers | till_invoices | null: what was stated about the source's numbers), waiting, list [{ eventId, kind, day, amountMinor, vatMinor, documents [{ documentId, type (invoice | credit_note), number, status, issueDate, currency, totalMinor, openMinor }], paysMinor (what pays_invoice would settle, or null: several documents, another currency, nothing open), restMinor (what of the sale would stay on the clearing account) }] (at most 200), clearing and clearingName (the source's clearing account), answered (the same rows with said { actor, at }, said one by one to pay an invoice and not booked yet: book_settlement_sales with what invoices books them) }]. Names no payer; writes nothing.",
      ctxSchema({ system: STR, processor: STR }),
      (ctx, input) => settlementSaleQuestions(ctx, input as Record<string, unknown>),
    ),
    withPrevalidate(
      ctxAction(
        'answer_settlement_sale',
        'write:correctable:books',
        "Say what single sales or refunds of a settlement source are that wait: they carry an invoice number (settlement_sale_questions lists them with the invoices found), or another source books turnover too (settlement_pair_questions). answer pays_invoice: the sale is the payment of that invoice: a payment on the source's clearing account settles it up to its open amount, dated on the day of the sale, no turnover and no VAT a second time (under agreed terms; under received terms the invoice's VAT falls due with it); a refund pays out the credit note. documentId names the document where the number does not name one alone, or names another one. payment_of: a payment of a sale another source shows (of: { system, processor }, needed where more than one is in question): it moves the gross to that source's clearing account, no turnover and no VAT; where vat_return then names the payment because that source has not booked the sale (no_sale) or the refund (no_refund), the same word said once more, now that it is booked, ends the name. own: a sale of its own: it is booked by the import's rules (with its payout under settlement.book_with_bank_line). left_out: kept off the books, for example paid twice and paid back. withdraw: takes the answer back, and the sale waits again. book false: the answer alone, and book_settlement_sales books it. Refused with nothing written: sale_not_open, sale_source_which (others names them), sale_invoice_which (documents names them), sale_invoice_unknown, sale_invoice_paid, sale_invoice_currency, sale_amount, sale_booked, sale_booked_payment and sale_booked_with_payout (on the books: only the word that agrees with the booking can be said of it, own of turnover, payment_of of a payment of that source; it books nothing, and the refusal says how to undo the booking), sale_reversed_payment and sale_reversed_own (the import's entry was reversed, and it books a sale once: book it by hand and link it with resolve_settlement_event, handled_outside and entryId; pays_invoice still books the payment), sale_paid (reverse_payment first), sale_no_answer, settlement_template_missing, and every refusal of record_payment. A payment is taken back with reverse_payment; the sale then waits again. An agent proposes and a person decides (person_decides). The answer: payments [{ eventId, paymentId, entryId, documentId, number, paidMinor, restMinor (stays on the clearing account) }], sent (= booked + withPayout + refused), booked (entries and payments made), withPayout (its payout books it), refused [{ eventId, day, code }], said { actor, at } (null after withdraw). toBook [{ system, processor, what (rows | sales | invoices | fees), events, amountMinor }]: what of any source is free or refused by the books and not booked: book_settlement_sales takes a line as what and expect. refundOverCredit, only when a refund paid out more than the customer had: as the warning of record_payment (booked, the money has left). Said again under a new key, the same word books what the books refused then (period_locked). Idempotent per key.",
        ctxSchema(
          { system: STR, processor: STR, eventIds: { type: 'array', items: STR }, answer: { type: 'string', enum: [...SALE_ANSWERS] }, documentId: STR, of: { type: 'object', properties: { system: STR, processor: STR }, required: ['system', 'processor'] }, book: { type: 'boolean' }, reason: STR, idempotencyKey: STR },
          ['system', 'processor', 'eventIds', 'answer', 'idempotencyKey'],
        ),
        (ctx, input) => answerSettlementSale(ctx, input as Record<string, unknown>),
      ),
      (ctx, input) => prevalidateAnswerSettlementSale(ctx, input as Record<string, unknown>),
    ),
    withPrevalidate(
      ctxAction(
        'state_settlement_numbers',
        'write:correctable:books',
        "Say what the document numbers of ONE settlement source are, so nobody answers sale by sale. own_numbers: its own order numbers, never an invoice of TILL: its sales are booked by the template even where a number happens to be equal. till_invoices: numbers of invoices issued in TILL: from now on a sale that names one invoice and equals its open amount pays it by itself; every other one (part, too much, already paid, several, a refund) still waits for answer_settlement_sale. withdraw: takes the statement back and sends nothing. The newest statement holds; what is booked stays. In the same act the sales of this source it frees go through the import. An agent proposes and a person decides (person_decides). The answer: paid (of booked: the payments), sent (= booked + withPayout + refused), booked (entries and payments made), withPayout (its payout books it), refused [{ eventId, day, code }], waiting, bookedOtherwise (the sales booked otherwise than the answers say now, as in state_settlement_pair). refundOverCredit, only when a refund paid out more than the customer had: as the warning of record_payment (booked, the money has left). toBook [{ system, processor, what (rows | sales | invoices | fees), events, amountMinor }]: what of any source is free or refused by the books and not booked: book_settlement_sales takes a line as what and expect. The word books what it frees when it is said; said again it books nothing. Idempotent per key.",
        ctxSchema(
          { system: STR, processor: STR, answer: { type: 'string', enum: [...NUMBERS_ANSWERS] }, reason: STR, idempotencyKey: STR },
          ['system', 'processor', 'answer', 'idempotencyKey'],
        ),
        (ctx, input) => stateSettlementNumbers(ctx, input as Record<string, unknown>),
      ),
      (ctx, input) => prevalidateStateSettlementNumbers(ctx, input as Record<string, unknown>),
    ),
    // A43 §2c: two sources that show the same money. What one shows of the other is a person's answer.
    ctxAction(
      'settlement_pair_questions',
      'read',
      "The pairs of settlement sources that both book turnover (a shop's export and the card provider's export of the same orders), what was stated for each, and the sales that wait for an answer. While a pair is not stated, the sales and refunds of the source that came second wait under settlement.same_event_again hold (the default; code pair_waits), alone and in their payout; two sources that were both in use before this version are never held. vat_return names two sources with turnover (settlement.sourcePairs) until the pair is stated: a word on single sales (answer_settlement_sale) does not end that. The answer: pairs [{ source, other, statement ({ answer own | payments | both, from, reason, actor, at } or null), held, found: { sameNumber (sales of source with a number of other), sharedDays, equalDays (shared days with the same sum) } }]: found is what TILL saw, never an answer; waiting [{ system, processor, count, list [{ eventId, kind, day, amountMinor, vatMinor, number (the number it carries, as it is compared, or null), why (not_stated | no_number | several | no_template | reading_waits: its sale in the other source was read and is not booked yet: state_settlement_reading, then book_settlement_sales what rows | number_is_id: its number is the id of a sale of the other source that has no number, which proves nothing, so answer_settlement_sale says payment_of or own | before_day: it is from before the first day of the statement and the other source shows its number, so answer_settlement_sale says it), others }] (at most 200) }]; toBook [{ system, processor, what, events, amountMinor }]: sales that wait for nothing any more and are not booked, the payments of invoices apart, what the books refuse as it stands, and the fees they refused (what sales | invoices | fees; book_settlement_sales books them or says why not). With system, processor and other { system, processor } also pair, that one laid out: clearing (account numbers and names), sides (each source on the books and waiting: from, to, events, amountMinor), sameNumber, sharedDays, effect (what the sales of the source are, by month: payments, own with VAT, waiting; booked; noSale: the payments whose sale the other has not booked, by month; bookedOtherwise and wordsBeside as state_settlement_pair answers them; bothBefore: turnover of both from before the first day of the statement, which stays turnover), and with preview (the fields of state_settlement_pair) the effect as it would be and the act's answer or refusal, nothing written. Names no payer; writes nothing.",
      ctxSchema({ system: STR, processor: STR, other: { type: 'object', properties: { system: STR, processor: STR }, required: ['system', 'processor'] },
        // The fields of `state_settlement_pair`, tried and taken back.
        preview: { type: 'object', properties: { system: STR, processor: STR, others: { type: 'array', items: { type: 'object', properties: { system: STR, processor: STR }, required: ['system', 'processor'] } }, answer: { type: 'string', enum: [...PAIR_ANSWERS] }, from: STR, book: { type: 'boolean' }, reason: STR } } }),
      (ctx, input) => settlementPairQuestions(ctx, input as Record<string, unknown>),
    ),
    withPrevalidate(
      ctxAction(
        'state_settlement_pair',
        'write:correctable:books',
        "Say what ONE settlement source (system, processor) shows of the others named (others [{ system, processor }]), so no sale is booked as turnover twice. answer own: each has sales of its own, for good. payments: from the day in from on (left out: every day) its sales and refunds are payments of the other's: they go to the other source's clearing account, gross and without VAT, and turnover and VAT come from the other source alone; before that day they stay turnover, but a sale whose number the other source shows too waits for a word (before_day). With several others named, the document number says which one; without a hit the sale waits. both: a sale whose document number is that of exactly one sale of the other goes there; every other one waits until answer_settlement_sale says what it is. withdraw: takes the statement back and sends nothing. To say it the other way round, name the other source as system and processor. The newest statement of a pair holds. In the same act the sales it frees in the sources named go through the import; what it frees in another one stands in toBook. book false: the answer alone, and book_settlement_sales books what it frees. Nothing booked is moved: bookedOtherwise [{ system, processor, what, about (pair or invoice), others, events, amountMinor, vatMinor, periods (by MWST period), eventIds (at most 500, as many as answer_settlement_sale takes) }]: sales of any source booked otherwise than the answers say now, the names vat_return gives them (booked_beside: turnover that is a payment or has the number of an invoice; booked_unplaced: turnover, and open what it is; own_as_payment: a payment that is a sale of its own, its turnover missing; payment_unplaced: a payment, and open what it is; payment_elsewhere: a payment of another source than the one booked; payment_numbered: a payment with the number of an invoice). Nothing moves them: a word that agrees with the booking (answer_settlement_sale own or payment_of) settles one, else its entry is reversed and booked anew. wordsBeside counts the sales of this source with an answer of their own that differs from the statement: that answer goes on holding. Refused with nothing written: settlement_template_missing, pair_circle (no source would book the turnover), pair_not_stated. An agent proposes and a person decides (person_decides). The answer: statementIds, sent (= booked + withPayout + refused), booked (entries and payments made), withPayout (its payout books it), refused [{ eventId, day, code }], waiting, bookedOtherwise, wordsBeside. refundOverCredit, only when a refund paid out more than the customer had: as the warning of record_payment (booked, the money has left). toBook [{ system, processor, what (rows | sales | invoices | fees), events, amountMinor }]: what of any source is free or refused by the books and not booked: book_settlement_sales takes a line as what and expect. The word books what it frees when it is said; said again it books nothing. Idempotent per key.",
        ctxSchema(
          {
            system: STR,
            processor: STR,
            others: { type: 'array', items: { type: 'object', properties: { system: STR, processor: STR }, required: ['system', 'processor'] } },
            answer: { type: 'string', enum: [...PAIR_ANSWERS] },
            from: STR,
            book: { type: 'boolean' },
            reason: STR,
            idempotencyKey: STR,
          },
          ['system', 'processor', 'others', 'answer', 'idempotencyKey'],
        ),
        (ctx, input) => stateSettlementPair(ctx, input as Record<string, unknown>),
      ),
      (ctx, input) => prevalidateStateSettlementPair(ctx, input as Record<string, unknown>),
    ),
    // A43 §2d: the second step after an answer with book false, and the way for a sale something else freed.
    withPrevalidate(
      ctxAction(
        'book_settlement_sales',
        'write:correctable:books',
        "Book what was answered for ONE settlement source (system, processor) and is not booked yet. what rows: the rows of a second reading its statement counts (settlement_readings, toBook). what sales: the sales and refunds that wait for nothing any more and are turnover or payments of another source's sales (settlement_pair_questions, toBook), or only those in eventIds; what invoices: those that pay an invoice of TILL, in the same way; what fees: the fees and other events that are no sale and no payout, which the books refused (a locked month): they wait for no answer. Also a sale freed by something else, such as the order it pays coming in with the other source's file. They go through the import, so the template, the locks and the settings decide as always; under settlement.book_with_bank_line breakdown or members_via_clearing rows are taken in here and booked with their payout, and only invoices are booked here. expect { events, amountMinor } is what you saw; anything else is refused sales_changed with nothing written, and now says what it would be. It is the way for what a locked month refused, once the month is open: the word said again books nothing. What it cannot book it names in refused: period_locked again, refs_truncated (its references were too long to keep, so the next file books it), vat_not_exact and its like (the books refuse it as it stands), already_on_books, reading_waits and invoice_waits (it waits for a word again), settlement_template_invalid, settlement_template_incomplete (the template names this kind no more; the others are booked), clearing_account_unusable (the clearing account of its day is archived), same_id_open (under settlement.same_event_again book: a row with the id of an open sale and other figures, book that sale first). What the template leaves out now is not offered: sales_changed. An agent proposes and a person decides (person_decides). The answer: sales { events, amountMinor }, sent (= booked + withPayout + refused), booked (entries and payments made), withPayout (its payout books it), refused [{ eventId, day, code }]. refundOverCredit, only when a refund paid out more than the customer had: as the warning of record_payment (booked, the money has left). Idempotent per key.",
        ctxSchema(
          {
            system: STR,
            processor: STR,
            what: { type: 'string', enum: ['rows', 'sales', 'invoices', 'fees'] },
            eventIds: { type: 'array', items: STR },
            expect: { type: 'object', properties: { events: { type: 'integer' }, amountMinor: { type: 'integer' } }, required: ['events', 'amountMinor'] },
            reason: STR,
            idempotencyKey: STR,
          },
          ['system', 'processor', 'what', 'expect', 'idempotencyKey'],
        ),
        (ctx, input) => bookSettlementSales(ctx, input as Record<string, unknown>),
      ),
      (ctx, input) => prevalidateBookSettlementSales(ctx, input as Record<string, unknown>),
    ),
    // A43 §2 (D205), the table door: a CSV or XLSX export of a turnover source to ONE till-settlement/v1 document,
    // which then goes unchanged to settlement_review and import_settlement. The mapping is saved per source.
    ctxAction(
      'settlement_from_table',
      'read',
      "Turn a CSV or XLSX export of a turnover source (a shop, a payment processor, a till) into ONE till-settlement/v1 document, writing nothing; hand the answer's settlement UNCHANGED to settlement_review and then to import_settlement (there is no other import path, so the template, the idempotency on the event id and every refusal of the import apply). Input: system and processor (the source the document names), content (the CSV text) or contentBase64 (the file bytes, CSV or XLSX; the content is sniffed, a legacy .xls or an encrypted workbook refuses xls_unsupported), sheet (a worksheet of an XLSX; another name refuses sheet_not_found with the sheets), mapping (optional). A table of more than 10'000 rows, or a workbook unpacking past 40 MB, refuses table_too_large; a damaged one table_unreadable. The mapping is the one given (mappingSource given), else the source's saved one (set_settlement_table_mapping; saved; a file whose headers differ refuses table_mapping_mismatch with missing, added and a guessedMapping to start over from, so a different report of the same source never books twice), else a named profile whose headers the file carries (profile: Stripe itemized balance change from activity, Shopify Payments payout transactions; each labelled check on your own export), else a guess from the headers (guessed, the generic profile). A mapping: columns { day, amount (the signed gross, the effect on the processor balance), id (one header, or several composed into one id in their order), kind, net, vat, vatRate, fee, counterparty, description, documentNumber, payoutId, currency } (day and amount required), kindMap { <type cell>: <kind> } (a type the map does not name becomes other, which the template leaves to a person, and is named in warnings), kindDefault { positive, negative } (without a kind column; default sale and refund), vat.mode from_template (the default: the gross split at the rate of the template's tax code for the kind on the event's day, rounded once to the Rappen, so amount = net + vat and vat_not_exact never trips; the rounding is stated in the document's warnings; a kind under an INPUT code, a fee or a payout to a seller, is split only under vat.fees from_template, default none, so no unstated input VAT is invented) | stated (the export's vat or net column) | none, fee (a non-zero fee becomes its own processing_fee event with the id <id>:fee; feeSign deducted (default: a positive fee is taken from the balance) | signed), amountSign as_stated (default) | by_kind (the sign follows the kind), dateFormat yyyy-mm-dd | dd.mm.yyyy | dd.mm.yy | dd/mm/yyyy | mm/dd/yyyy, decimalSeparator, delimiter, encoding, headerRow. A row is identified ONLY by its id: the id column, or up to five columns composed into one id (a JSON array of the parts; a day column contributes its parsed ISO day, and under idDayPrecision second (default day) also the time of day the cell carries, YYYY-MM-DDTHH:MM:SS as written with any zone suffix dropped; a workbook date-typed cell then refuses id_time_unknown). A mapping without an id refuses id_column_missing with candidates to compose and, so the mapping can be completed, the headers, preview rows and the mapping so far; a row whose id cells are all blank refuses missing_id; an id that repeats within the file refuses every such row id_not_unique. A row is refused with its row number and a code (not_a_movement, unreadable_day, unreadable_amount, unreadable_fee, unreadable_vat, currency_mismatch, rate_era_unknown), left out of the document and named in its warnings. The answer: system, processor, container (csv | xlsx), sheets, sheet, headers, rows (the first 20 { row, cells, parsed: the event it was read as { id, day, kind, amountMinor } or the refusal { code } }), typeCells (every distinct type cell, at most 200), idTextAsNumber (text id columns a workbook holds as number cells: Excel may have dropped leading zeros or shortened long ids, warned), rowCount, mappingSource, mapping, profile { id, label, docsUrl, note }, templateSaved (without a template from_template computes no VAT: save one with set_settlement_template and read again), sameAsBooked [{ eventId, row }] (events whose id is already booked with the same figures: the import answers them already_imported and books nothing again; shown, never swallowed), sameIdOtherFigures [{ eventId, row }] (the id is booked with other figures: the import refuses event_amended), feedSaved (the source also has a settlement feed: a second id space, warned); a mapping that is not the saved one (given, a profile, the guess) and derives ids otherwise than what booked for the source (the saved mapping, else the recipe each booked table event carries in refs.tableIdRecipe) refuses event_id_derivation_changed unless confirmIdChange: true (a person's: a governed seat sending it is refused person_decides); savedMapping, savedHeadersDiffer { missing, added } | null (a given mapping is always compared with the saved one's headers), idRecipeDiffers (the given mapping derives ids otherwise than the saved one), bookedEvents (what a replaced mapping could book again), settlement (the document), refusedRows [{ row, code, reason, cells }], totals { rows, events, amountMinor (every event amount of the document: the processor balance change the import then expects), feeMinor, table { events, amountMinor, feeMinor } (the same for every event the table's readable rows state, before any row or day is left out) }, warnings. D206, the whole-day mode: under the setting settlement.table_event_id column_else_day (default column), a mapping without an id and with wholeDays true (a person's confirmation that the export lists every row of each day it covers; refused day_mode_payout_mapped when payoutId is mapped) reads the table by whole days: each row is day:<ISO day>#<n>, n from a sort on parsed values only (the stated amount, the fee, the folded type cell, then the file order), a fee <id>:fee; a day with a row that cannot be read refuses its rows day_incomplete, a row whose day cannot be read refuses the whole table unreadable_day, a day of today or later day_not_over; each day is compared with what the source holds (every event the import has seen, any door): new (books whole), passed (the books hold exactly these whole-day events: handed to the import unchanged, which answers already_imported, ignored, or books a straggler), in_books (otherwise the same amounts: left out, its rows listed in sameAsBooked), differs (left out, its rows refused day_differs; book the difference by hand). The answer adds dayMode, days [{ day, status new | passed | in_books | differs | incomplete | edge_excluded | edge_unconfirmed | not_over, edge first | last | both | null, rows, file { events, amountMinor }, books { events, amountMinor } | null }] and edgeDays { mode, first, last, confirmed } (the first and last day the import treats as possibly cut, kept in the document: under settlement.table_edge_days ask the import books them only when its own confirmEdgeDays names them; confirmEdgeDays here only previews that answer). In the id mode, a day the source holds by whole-day ids stays gated the same way. An id-less refusal carries dayModeAvailable.",
      ctxSchema({ system: STR, processor: STR, content: STR, contentBase64: STR, sheet: STR, mapping: TABLE_MAPPING, confirmIdChange: { type: 'boolean' }, confirmEdgeDays: { type: 'array', items: STR } }, ['system', 'processor']),
      (ctx, input) => settlementFromTable(ctx, as(input)),
    ),
    withPrevalidate(
      ctxAction(
        'set_settlement_table_mapping',
        'write:reversible:books',
        "Save the column mapping a CSV or XLSX export of ONE settlement source (system and processor, matched trimmed and case-insensitively) is read by in settlement_from_table: mapping (the shape settlement_from_table describes: columns, kindMap, kindDefault, vat.mode, fee and amount signs, the reader options) and headers (the table's headers it was made for; every mapped column must be one of them, and a later file with other headers refuses table_mapping_mismatch), or instead profile, a till-import-profile/v1 file of kind settlement_table (as get_settlement_table_mapping exports it). A mapping without an id refuses id_column_missing (with candidates and dayModeAvailable), unless settlement.table_event_id is column_else_day and the mapping says wholeDays: true (the whole-day mode, D206; never with payoutId mapped: day_mode_payout_mapped); turning wholeDays on is a person's confirmation, audited confirm_whole_days, and a governed seat executing it is refused person_decides. While events are booked for the source, a save that changes the id recipe (the scheme, the id columns and which of them is the day) or the header set refuses event_id_derivation_changed (changed, bookedEvents): the new mapping would mint other ids for the same rows and a later export would book them again; confirmIdChange: true saves it anyway, recorded in the change row and as its own audit row (reason optional); a first save with no mapping saved is checked against the recipe the booked table events carry. Confirming is a person's act: an agent seat's call is drafted as a Vorschlag, and a governed seat executing a confirmed id change is refused person_decides. Saving replaces the mapping; a save of the mapping in force is a no-op (changed: false). Every change is kept with the old and new mapping, who and when, and an audit row. Books nothing: what it decides is how later tables become events, which import_settlement then books. Refuses invalid_input naming the field, unsupported_schema for another profile format. Idempotent per key.",
        ctxSchema(
          { system: STR, processor: STR, mapping: TABLE_MAPPING, headers: { type: 'array', items: STR }, profile: { type: 'object' }, confirmIdChange: { type: 'boolean' }, reason: STR, idempotencyKey: STR },
          ['system', 'processor', 'idempotencyKey'],
        ),
        (ctx, input) => setSettlementTableMapping(ctx, as(input)),
      ),
      (ctx, input) => prevalidateSetSettlementTableMapping(ctx, as(input)),
    ),
    ctxAction(
      'get_settlement_table_mapping',
      'read',
      'The saved table mapping of one settlement source (system and processor), or of every source when neither is given: mappings [{ mappingId, system, processor, mapping, headers, profile (the mapping as a till-import-profile/v1 file of kind settlement_table, to export and import with set_settlement_table_mapping profile), updatedBy, updatedAt }], and profiles (the built-in ones: the generic guess, and each named profile with its id, label, docsUrl, note and the headers it matches). An unknown source answers an empty list. Writes nothing.',
      ctxSchema({ system: STR, processor: STR }),
      (ctx, input) => getSettlementTableMapping(ctx, as(input)),
    ),
    // D203, the Umsatz page's figures from the books (never a payout, never the feed) and the periods' state.
    ctxAction(
      'turnover_summary',
      'read',
      `Der Umsatz aus dem Buch (turnover from the books, D203) for a window from..to (YYYY-MM-DD, at most ${TURNOVER_MAX_DAYS} days): sums over POSTED journal entries dated in it, the year-end close excluded like the Erfolgsrechnung (income_statement), so turnoverNetMinor equals the Erfolgsrechnung's 3xxx lines to the Rappen. It never reads a processor payout as turnover and never reads the settlement feed: an event counts once import_settlement or its payout's bank line booked it (settlement_review shows what is still to book). Input: from, to, compare (${TURNOVER_COMPARE.join(' | ')}, default previous_period: the same length right before, by whole months when the window is whole months; previous_year: the same dates a year earlier), top (0..${TURNOVER_TOP_MAX} customers named, default 10). The answer: period, vatMethod (effektiv | saldo | pauschal | none, the method on the last day of the period), compare { mode, from, to } or null, totals and previous (the compare window, or null) each { turnoverNetMinor (credit minus debit on the Erfolgsrechnung's Nettoerlöse accounts, 30xx to 38xx of type income or expense), settlementTurnoverMinor (the part the settlement sources carry, at most the turnover), outputVat { amountMinor (2200 ONLY in what import_settlement or a payout's bank line booked for a sale or refund event, and their reversal chains, never an invoice, a manual entry or the MWST-Saldierung), formLines (the ESTV Ziffern of those revenue lines' tax codes, e.g. 303) }, feeInputVat { amountMinor (1170 and 1171 in the processing_fee and service_fee events' entries and their reversals), formLines (e.g. 405) } or null under saldo or pauschal (no input VAT is deducted), sales { count (settlement sale events whose posted entry is dated in the window, carries a positive revenue net and stands through the window end by its reversal chain; invoices and manual entries are turnover but no settlement sale), netMinor, averageMinor }, reductionsMinor (refunds, credit notes, reversals), payouts { count, amountMinor (what left the saved templates' clearing accounts to the bank, or what reached the bank where its bank line booked the events too; never turnover) }, entries }, byMonth [{ month, turnoverNetMinor, bySource }], previousByMonth [{ month, turnoverNetMinor }] (the compare window's months in order, or null), bySource [{ key (settlement:<system>:<processor> | invoices | other), kind, system, processor, turnoverNetMinor, salesCount }] (sums to the total), byCustomer { top [{ key, name, email, masked, turnoverNetMinor, salesCount }], rest { customers, turnoverNetMinor } } (a settlement payer masked for an agent seat unless settlement.agent_sees_email is shown), accounts { revenue, outputVat, inputVat, clearing }. payoutsNotRead [{ entryId, number, date, reason }] names every payout of the period that was booked with its events in one entry and cannot be read event by event (reason lines_not_the_plans: its lines do not add up to what the events stated; event_unknown: the feed never showed an event): such an entry counts with its lines, but no sale, payer or kind of event is read from it, so sales and the sale's VAT are too low by it. Empty in a book TILL wrote. Writes nothing.`,
      ctxSchema({ from: STR, to: STR, compare: { type: 'string', enum: [...TURNOVER_COMPARE] }, top: { type: 'integer' } }, ['from', 'to']),
      (ctx, input) => turnoverSummary(ctx, as(input)),
    ),
    ctxAction(
      'turnover_entries',
      'read',
      `Die Buchungen hinter einer Umsatzzahl: the posted entries one figure of turnover_summary is made of, newest first; their amounts add up to that figure to the Rappen (totalMinor and count cover every booking, rows one page). Input: from, to (the summary's window), figure (${TURNOVER_FIGURES.join(' | ')}, default turnover; fee_input_vat is refused under saldo or pauschal, which deduct none), and to narrow it month (YYYY-MM), source (a bySource key) and customer (a byCustomer key, none for bookings that name nobody, or rest for everyone the summary summed as rest; give the same top as there), limit (0..${TURNOVER_ENTRIES_MAX}, default 50), offset. The answer: period, figure, rows [{ entryId (journal), part (from 1 where a payout's bank line booked several events in one entry: each is a row of its own; else null), date, text (null while this reader may not see who paid or bought), amountMinor (what the booking adds, negative when it lowers), source, sourceKind, system, processor, eventKind (the kind of the settlement event it goes back to, or null), customer { key, name, email, masked } or null, document { id, type, number } (the invoice or credit note this entry posted) or null, reversesEntryId, accounts [{ number, name }] (the revenue accounts it counts on, or a payout's clearing account, or its bank account when booked with its events) }], count, totalMinor, limit, offset. Or the bookings behind one value of the Umsatz board: chartId (a chart of the board, with forPerson the person's) or chart (one not stored), with from and to the page's period, key (a category of turnover_chart_data, without it the total) and series (one of its series; previous for the comparison, trend with a month as key); figure, month, source, customer and top are then the chart's and refused here. That answer also carries value and measure, and its period is the one of the value. A row's eventUnsure is true for a part of a payout entry whose event states the same net and VAT as another event of that entry on another account or tax code: the book does not record which of the two these lines are, the amounts are the lines' either way. payoutsNotRead is the summary's (not in a chart's answer). Writes nothing.`,
      ctxSchema(
        {
          from: STR,
          to: STR,
          figure: { type: 'string', enum: [...TURNOVER_FIGURES] },
          month: STR,
          source: STR,
          customer: STR,
          top: { type: 'integer' },
          chartId: STR,
          chart: { type: 'object' },
          key: STR,
          series: STR,
          forPerson: STR,
          limit: { type: 'integer' },
          offset: { type: 'integer' },
        },
        ['from', 'to'],
      ),
      (ctx, input) => turnoverEntriesOf(ctx, as(input)),
    ),
    ctxAction(
      'settlement_periods',
      'read',
      "Which settlement periods are booked, open or empty, for the Umsatz period control (D203): periods of unit (quarter | month | year, a year being the business year of the book, which starts on yearStart; default the setting settlement.review_period) around a day (around, default today in Zurich), before (0..36, default 8) and after (0..12, default 4) the one around it, each { from, to, state (to_book: an observed event waits, never booked and its latest import outcome refused or left to a person, without an active ignore or handled-outside answer; waits_payout: observed sales or fees are in no booking until their payout comes; booked: events booked or observed and nothing waits; empty: nothing observed), booked, waiting, waitingForPayout, observed }. It reads what an import or a pull recorded (a period nobody pulled yet is empty; settlement_review fetches it). Writes nothing.",
      ctxSchema({ unit: { type: 'string', enum: ['quarter', 'month', 'year'] }, around: STR, before: { type: 'integer' }, after: { type: 'integer' } }),
      (ctx, input) => settlementPeriods(ctx, as(input)),
    ),
  ];
}
