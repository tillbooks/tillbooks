/**
 * C02's ten verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `dealActions` precedent), so several agents appending to the append-only registry at once collide
 * over a line rather than a block.
 *
 * Eight writes are the quote lifecycle (create, update, send, accept, decline, expire-sweep, revise,
 * convert); two reads are the detail and the list. Every verb is a thin adapter over `core/sales`'s
 * quote engine, which itself wraps A10's shared document machine (no new tables, no posting path).
 * REST twins ride the shared registry automatically, as for every other verb.
 *
 * NO verb here holds an `ActionInvoker`: the quote engine reaches A10 directly, never back through
 * the dispatch, so there is no capability to launder. The C01 seam (`deals_to_quote`) reaches
 * `quotes_create` through the dispatch as the CALLING actor, and that gate is A24's, checked live.
 *
 * As with `fx-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  createQuote,
  updateQuote,
  sendQuote,
  acceptQuote,
  declineQuote,
  sweepExpiredQuotes,
  reviseQuote,
  convertQuote,
  getQuote,
  listQuotes,
} from '../core/sales/index.js';
import type { ActionKind } from './actionKind.js';
import { LINE_BLOCK_OVERRIDE, LINE_DISCOUNT, LINE_STAMPS } from './nested-schemas.js';
import { EXPECT_VERSION, lineFieldRefusal, withNestedFieldSetting } from './input-boundary.js';
import { fieldAnswerForReader } from '../core/customization/fields.js';
import { documentWaitsForFields } from '../core/customization/ownValues.js';
import { CUSTOMER_REASON, OVERRIDE_CUSTOMER } from './customer-standing-inputs.js';

export interface QuoteActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The quote verbs, in append order. */
export function quoteActions(h: QuoteActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  // A quote line: like A10's document line, but `unitPriceMinor` is OPTIONAL because an item line is
  // priced once through D00's resolver and snapshotted (a free-text line still needs a price).
  const QUOTE_LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        ...LINE_STAMPS,
        itemId: STR,
        id: { type: ['string', 'null'], description: 'The line id the last read answered. D315: a line sent with it is rewritten under it, so the id stays and everything that hangs on the line (its order link, billed hours, rebilled expenses, texts, the fill stamps) follows it whatever else changes. G1 (items.units on): the id must name a line of this document, else line_id_unknown; on that line an omitted unit keeps its unit stamp and a left-out price keeps its price; a named unit other than the stock unit carries unitNum and unitDen (else unit_factor_required), which must be the live factor or the stored triple of the line with this id (else unit_factor_changed: re-stamp with document_item_changes_apply restamp). Without an id the line is priced as a new line: it keeps no unit stamp and no left-out price. Send the id of every line that stays, and id null for a new line. A line without an id is the stored line only when it says exactly the same (article, words, quantity, unit, price, day of service, VAT code) or names its soLineId; when a stored line that bills hours or an order, or carries a text of its own, is left over beside a line without an id, the save is refused line_ids_needed, names both and changes nothing. An order line the draft no longer bills answers the warning order_released, one it bills with less than before order_reduced (both in the unit of the order line), hours time_released. A line that bills an order line and stays keeps it: naming that order line on another line is refused. A price without a unit on an item sold in several units is refused unit_factor_required.' },
        description: STR,
        quantityMilli: INT,
        unitPriceMinor: INT,
        discount: LINE_DISCOUNT,
        priceOpen: { type: 'boolean', description: 'US-A10.28: the line has no price yet: leave unitPriceMinor out. It counts as 0; a later price settles it.' },
        taxCode: STR,
        supplyDate: STR,
        // US-C02.11 (S5a): an optional position; it never counts in the total and converts only when picked.
        optional: BOOL,
        // D00 G1 (US-D00.37): the line's unit, under items.units = on.
        unit: { type: 'string', description: 'D00 G1 (US-D00.37): the unit this line is in (a unit of the item, items.units on); default the item sales unit, else its stock unit. A fill stamps unit, unitNum and unitDen and prices in that unit: a price row in the unit, else the stock-unit price converted exactly. Refused: setting_off (items.units off), unit_factor_invalid (a unit the item does not know), unit_conversion_inexact (a quantity or price that does not convert exactly).' },
        fillFromItem: {
          type: 'boolean',
          description:
            'D00 S1: fill this line from its item (needs itemId). Price at the line date (else the document date, else today) for the document contact, the item VAT code and text, per the setting items.line.fill; what the call states wins. Refused: item_archived, item_draft, item_not_sold, tax_code_required (while VAT-registered), price_required (items.line.fill name_only), tax_code_wrong_direction (a code that is not a sales code), archived_tax_code (an inactive code), currency_mismatch. Absent: the line is written as before.',
        },
        filledFromItemAt: {
          type: 'string',
          description: 'D00 S1: when the line was filled from its item (answered on every read). Send it back unchanged on a rewrite of the lines; a currency change of a draft holding a filled line is refused (currency_mismatch).',
        },
        supplyPeriodEnd: STR,
        ...LINE_BLOCK_OVERRIDE,
      },
    },
  } as const;

  /** US-C02.11: a list of quote positions (1, 2, ...). */
  const POSITIONS = { type: 'array', items: INT } as const;

  const QUOTE_PATCH = {
    type: 'object',
    properties: { contactId: STR, currency: STR, intro: STR, outro: STR, validUntil: STR, lines: QUOTE_LINES },
  } as const;

  const QUOTES_UPDATE_INPUT = ctxSchema({ quoteId: STR, patch: QUOTE_PATCH, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['quoteId', 'patch']);

  const QUOTES_CREATE_INPUT = ctxSchema(
        {
          contactId: STR,
          dealId: STR,
          currency: STR,
          validUntil: STR,
          intro: STR,
          outro: STR,
          lines: QUOTE_LINES,
          overrideReason: CUSTOMER_REASON,
          idempotencyKey: STR,
        },
        [],
      );
  return [
    ctxAction(
      'quotes_create',
      'write:reversible:internal',
      'Lege eine Offerte an: a priced offer on a C00 contact. Each line resolves its price once through D00 (contact list, segment list, item base) and its tax code once through the item A05 default, then snapshots both as literals on the shared document_line row (the freeze). Rides A10 createDocument (type quote), always a draft, and POSTS NOTHING (quote has a no-op poster). valid_until is the OR Art. 3 binding window and must be today or later; deal_id links a C01-seeded quote. Foreign contact/item ids are refused (invalid_reference, H-TENANT).',
      QUOTES_CREATE_INPUT,
      (ctx, input) => withNestedFieldSetting(ctx, 'quotes_create', QUOTES_CREATE_INPUT, input, () => createQuote(ctx, as(input))),
    ),
    ctxAction(
      'quotes_update',
      'write:reversible:internal',
      'Bearbeite eine Offerte im Entwurf: retitle the contact, re-price lines (re-resolved and re-snapshotted exactly as create), or set validUntil/intro/outro. Draft-only: A10 refuses a patch on an issued or later quote (document_immutable), which is the tax/total freeze at work. A validity in the past is refused (validity_in_past).',
      QUOTES_UPDATE_INPUT,
      (ctx, input) =>
        // The top level stays fixed (US-A10.31); a field inside a line follows `mcp.unknown_nested_fields` (US-A11.39).
        lineFieldRefusal('quotes_update', QUOTES_UPDATE_INPUT, input) ??
        withNestedFieldSetting(ctx, 'quotes_update', QUOTES_UPDATE_INPUT, input, () => updateQuote(ctx, as(input))),
    ),
    ctxAction(
      'quotes_send',
      'write:correctable:outbound',
      'Versende eine Offerte (P8 outbound, draft-gated): one atomic write issuing the gap-free O-number (no ledger posting), minting the single-use e-accept token (only its hash is stored), and moving the quote to sent. Returns the local artifact plus transmitted:false / reason:cloud_tier: the OSS core produces the PDF and the accept link and stops; email/portal delivery is the cloud tier (needs_dispatch_module). The G05 send log records one artifact_created row (list_dispatches). A quote with no lines is refused (no_lines); a non-draft quote is refused (illegal_transition). Idempotent: a replay returns the original token and number, never a second of either.',
      ctxSchema({ quoteId: STR, overrideCustomer: OVERRIDE_CUSTOMER, overrideReason: CUSTOMER_REASON, idempotencyKey: STR, expectVersion: EXPECT_VERSION }, ['quoteId']),
      (ctx, input) => documentWaitsForFields(ctx, input.quoteId) ?? sendQuote(ctx, as(input)),
    ),
    ctxAction(
      'quotes_accept',
      'write:final:statutory',
      'Nimm eine Offerte an: either by the single-use token (the cloud accept host, the one write reachable without an authenticated actor, scoped to exactly one quote by its H-TENANT token-hash lookup) or by quoteId + actor (the human "Als angenommen markieren"). Refuses acceptance after valid_until (quote_expired, OR Art. 3), stamps accepted_by, invalidates the token (single-use), and moves the quote to accepted. pickedOptions names the optional positions the customer takes (a position the quote lacks: unknown_position; a required one: invalid_input); the picks are stored once and are part of the record, and the result carries the accepted figures. Posts nothing; conversion is a separate step.',
      ctxSchema({ quoteId: STR, token: STR, actor: STR, acceptedBy: STR, pickedOptions: POSITIONS, idempotencyKey: STR }, []),
      (ctx, input) => acceptQuote(ctx, as(input)),
    ),
    ctxAction(
      'quotes_decline',
      'write:correctable:internal',
      'Lehne eine Offerte ab (by quoteId or token): moves the quote to declined, persists an optional decline_reason, invalidates the token, and logs the timeline note (OP5). A declined quote can only be superseded by a revision.',
      ctxSchema({ quoteId: STR, token: STR, declineReason: STR, idempotencyKey: STR }, []),
      (ctx, input) => declineQuote(ctx, as(input)),
    ),
    ctxAction(
      'quotes_expire_sweep',
      'write:correctable:internal',
      'Verfallene Offerten kehren aus der offenen Liste: for every sent quote past its valid_until, transition it to expired so lists and forecasting never count a dead offer. Agent-scheduled; the Studio list triggers the same verb lazily. Returns { expired: N }. A no-op when nothing is past validity.',
      ctxSchema({ idempotencyKey: STR }, []),
      (ctx, input) => sweepExpiredQuotes(ctx, as(input)),
    ),
    ctxAction(
      'quotes_revise',
      'write:correctable:internal',
      'Revidiere eine gesendete/abgelehnte/abgelaufene Offerte: clones the FROZEN lines byte-for-byte into a new draft (version n+1, supersedes_id at the old row) and retires the old version as superseded, invalidating its token. A draft is edited in place, not versioned (edit_draft_instead); an accepted or converted quote is the binding record and is refused (illegal_transition).',
      ctxSchema({ quoteId: STR, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['quoteId']),
      (ctx, input) => fieldAnswerForReader(ctx, 'quotes_revise', reviseQuote(ctx, as(input))),
    ),
    ctxAction(
      'quotes_convert',
      'write:correctable:internal',
      'Wandle eine angenommene Offerte um in einen Auftrag (order) oder direkt in eine Rechnung (invoice): a DIRECT 1:1 pass-through to A10 convertDocument, which copies the frozen lines (the VAT trace travels with them): every required line plus the picked options, or only the listed positions (a position the quote lacks: unknown_position; an option not picked: option_not_picked; none: no_lines). The quote becomes converted, also after a subset. C02 posts nothing; revenue is recognised only when A11 later issues the invoice. The same conversion again (same target, same positions) returns the existing target; any other conversion of a converted quote, or one beside a D03 sales order, is refused (already_converted, naming the target and its status; the way out is duplicate_document). A non-accepted quote is refused (illegal_transition).',
      ctxSchema({ quoteId: STR, to: STR, positions: POSITIONS, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['quoteId', 'to']),
      (ctx, input) => fieldAnswerForReader(ctx, 'quotes_convert', convertQuote(ctx, as(input))),
    ),
    ctxAction(
      'quotes_get',
      'read',
      'Lies eine Offerte mit Positionen, Statusverlauf und den C02-Feldern (validUntil, version, dealId, intro/outro, acceptedBy, declineReason). replaces and replacedBy name the version before and after it, targets what it was turned into (kind, id, number, positions). A sent quote past its validity is flagged expired on read (derived, never mutating; the sweep does the durable transition).',
      ctxSchema({ quoteId: STR }, ['quoteId']),
      (ctx, input) => getQuote(ctx, as(input)),
    ),
    ctxAction(
      'quotes_list',
      'read',
      'Liste die Offerten (P5): filter by status or contact. Only the newest version of a chain shows by default (a superseded quote is hidden unless includeSuperseded); each row carries validUntil, version and a derived expired flag. savedViewId applies a saved view (G00): its stored filters merge underneath any filter named explicitly here.',
      ctxSchema({ status: STR, contactId: STR, includeSuperseded: BOOL, savedViewId: STR }, []),
      (ctx, input) => listQuotes(ctx, as(input)),
    ),
  ];
}
