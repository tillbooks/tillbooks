/**
 * C00's contacts / CRM verbs, defined here and spread into `ACTIONS` as one line (the `fxActions`
 * precedent).
 *
 * A09 already exposes the contact CRUD (`create_contact`, `update_contact`, `get_contact`,
 * `list_contacts`, `archive_contact`, `unarchive_contact`) and the C00 engine EXTENDS those in
 * place, so they are not re-declared here. What is genuinely NEW is C00's CRM surface: tag/segment,
 * the OP5 activity log and its timeline, dedupe/merge, CSV import, and the revDSG anonymise path.
 *
 * As with `fx-actions.ts` and `customization-actions.ts`, the helpers arrive as a parameter rather
 * than an import, so the module graph stays acyclic: `registry.ts` imports this file and this file
 * must not import it back. Every write carries `workspace_id` + an idempotency key and gates on
 * A24 (`manage_master_data` for writes, `read_master_data` for the timeline read), which is the
 * contact entity's own capability: merge and anonymise are elevated in the spec, realized as
 * `manage_master_data` in the A24 model shipped today (a finer split is a future A24 retrofit).
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  tagContact,
  logActivity,
  contactTimeline,
  setHeadOffice,
  headOfficeShapeRefusal,
  mergeContacts,
  importContacts,
  checkContactImport,
  anonymiseContact,
  listContactTemplates,
  saveContactTemplate,
  deleteContactTemplate,
} from '../core/sales/index.js';
import { customerStanding } from '../core/sales/customerStanding.js';
import { customerExposure } from '../core/sales/customerExposure.js';
import { standingCallRefusal } from '../core/sales/standingCalls.js';
import { decideCreditLimit, setCreditLimit, setCustomerStanding } from '../core/sales/customerStandingWrites.js';
import type { ActionKind } from './actionKind.js';
import { CONTACT_IMPORT_RESOLUTIONS, CONTACT_IMPORT_ROWS, CONTACT_TEMPLATE_VALUES } from './nested-schemas.js';

export interface ContactActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** US-C00.H1: a call that does not say what the relation becomes is told before it is a proposal. */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
}

/** The C00 CRM verbs, in append order. */
export function contactActions(h: ContactActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR } = h;
  // D343: a reason stands only beside somebody TILL knows, so any other call is refused before it becomes a proposal.
  const aboutSomebody = (def: ActionDef): ActionDef => withPrevalidate(def, (ctx, input) => standingCallRefusal(ctx, def.name, input));
  const STR_LIST = { type: 'array', items: STR } as const;
  const STR_OR_NULL = { type: ['string', 'null'] } as const;
  const DAY_OR_NULL = { type: ['string', 'null'], format: 'date' } as const;

  return [
    ctxAction(
      'contacts_tag',
      'write:reversible:internal',
      'Tag a contact: merge role and segment values into its roles/segments (deduplicated, case-preserving). Unlike update_contact, which sets the arrays absolutely, this UNIONS the new values into the existing set. Tags are free-text (trimmed, at most 40 chars each, at most 50 per contact), never a fixed enum.',
      ctxSchema({ contactId: STR, roles: STR_LIST, segments: STR_LIST, idempotencyKey: STR }, ['contactId']),
      (ctx, input) => tagContact(ctx, input as never),
    ),
    ctxAction(
      'contacts_log_activity',
      'write:correctable:internal',
      'Log a note, call, email, meeting or task on a contact (the OP5 activity seam). occurredAt may be backdated but never future-dated; the stream is append-only (a wrong note is corrected by a new note). kind is one of note|call|email|meeting|task.',
      ctxSchema(
        { contactId: STR, dealId: STR, kind: STR, body: STR, occurredAt: STR, idempotencyKey: STR },
        ['contactId', 'kind', 'body'],
      ),
      (ctx, input) => logActivity(ctx, input as never),
    ),
    ctxAction(
      'contacts_timeline',
      'read',
      "Read a contact's activity timeline, newest first (P5). Following a merge chain, a read of a merged-away contact returns the survivor's consolidated timeline.",
      ctxSchema({ contactId: STR }, ['contactId']),
      (ctx, input) => contactTimeline(ctx, input as never),
    ),
    withPrevalidate(ctxAction(
      'contacts_set_head_office',
      'write:reversible:books',
      'Say that a company belongs to a head office, and whether that head office pays its invoices (US-C00.H1). headOfficePays: true lets one payment recorded with the head office as counterpartyId settle invoices and booked reminder fees of its branches; without it, and for everybody else, record_payment refuses allocation_counterparty_mismatch as before. headOfficeId is always said: null ends the relation, a call without it is refused invalid_input; booked payments stay as they are. One level, two live companies: refused invalid_head_office with why self, not_company, is_branch, has_branches, archived or erased. get_contact answers headOffice and branches.',
      ctxSchema(
        {
          contactId: { ...STR, description: 'The branch.' },
          headOfficeId: { type: ['string', 'null'], description: 'The head office, or null to end the relation.' },
          headOfficePays: { type: 'boolean', description: 'The head office pays the invoices of this company. Default false.' },
          idempotencyKey: STR,
        },
        // Not headOfficeId: a required field refuses null, and null is how a relation ends. The engine refuses a missing one.
        ['contactId', 'idempotencyKey'],
      ),
      (ctx, input) => setHeadOffice(ctx, input as never),
    ), (_ctx, input) => headOfficeShapeRefusal(input as never) ?? undefined),
    ctxAction(
      'contacts_merge',
      'write:final:erase',
      'Merge a duplicate contact into a survivor: re-points every live foreign key that names the source (documents, activities, employer links) to the target and tombstones the source. No posting and no journal effect. It does NOT freeze what an already-issued invoice re-renders as: A11 keeps no snapshot and reads the live contact row, so the survivor identity is what a re-rendered QR-bill carries. When the two roles differ the survivor is promoted to partyRole "both" and the result says so. Idempotent; a self-merge or a tombstone target is refused. With items.price.approval = by_other a merge that gives either customer another price (other segments, another own list) is refused price_change_needs_approval with prices (item, day, before, after); own list prices of the source arrive waiting and are named in pricesWaiting.',
      ctxSchema({ sourceId: STR, targetId: STR, idempotencyKey: STR }, ['sourceId', 'targetId']),
      (ctx, input) => mergeContacts(ctx, input as never),
    ),
    ctxAction(
      'contacts_import_check',
      'read',
      'Sieh eine Kontaktdatei durch, bevor etwas angelegt wird (C00 US-C00.5): the same rows contacts_import takes, and it writes nothing. known[] names each row that looks like a known contact or like an earlier row of this file: candidates (contactId, name, archived, why: email, uid or name_zip, and differs: the fields where the file says something else than the known contact, nothing of which is taken over; plus what TILL holds for that contact: email, zip, city, vatNumber, partyRole and lastInvoiceDate, the day of its newest issued invoice, null when there is none or when you may not read sales) and sameAsRows (an earlier row of this file that is the same party, counted from 0). usual says what becomes of such a row without an answer (setting contacts.import_duplicate: review = not created, import = created and named). Then send contacts_import once with resolutions for the rows named. The import holds a row only against contacts that exist when it reaches the row, so a row named only for an earlier row that is itself left out is created unless you answer skip. A file with a wrong currency or terms is refused as the import refuses it (invalid_import_row); a row without a name is refused by the import only.',
      ctxSchema({ rows: CONTACT_IMPORT_ROWS }, ['rows']),
      (ctx, input) => checkContactImport(ctx, input as never),
    ),
    ctxAction(
      'contacts_import',
      'write:correctable:internal',
      'Import already-parsed contact rows with duplicate detection. A row takes every create_contact field (address with street, houseNo, zip, city, country; defaultCurrency; paymentTermsDays; paymentTermsRule; lang; kind and the rest) and is validated like create_contact; rows matching an existing contact on email, UID, or name+postcode come back in duplicates[] (never auto-merged) so the operator resolves each: send only the held rows again, under a new idempotencyKey, with resolutions [{row, action}] (row counts from 0 in the rows sent; import creates it although it looks known and names it in importedAnyway[], skip leaves it out); a row without one follows the setting contacts.import_duplicate (default: not created). The file is all or nothing: a defaultCurrency outside the A06 list or paymentTermsDays outside 0 to 365 refuses it with invalid_import_row naming row and field, and no row is committed. Returns {created, createdIds, skipped, duplicates, importedAnyway?}.',
      ctxSchema({ rows: CONTACT_IMPORT_ROWS, resolutions: CONTACT_IMPORT_RESOLUTIONS, idempotencyKey: STR }, ['rows', 'idempotencyKey']),
      (ctx, input) => importContacts(ctx, input as never),
    ),
    ctxAction(
      'contacts_anonymise',
      'write:final:erase',
      'Anonymise a contact on a valid revDSG deletion request, bounded by OR 958f: blanks the personal fields and redacts the activity bodies while keeping the row ids so posted-document FKs stay intact. Erases the whole merge identity (the contact plus every duplicate merged into it), so pass the SURVIVOR: a merge tombstone is refused and names it. Refuses while any unsettled receivable or obligation is still live (draft, issued, sent, accepted, confirmed, partially_paid), because an unpaid claim is an overriding interest and OR 958f Abs. 3 needs the retained record to stay readable. Also refuses open_guthaben while a posted payment over the identity holds an unapplied amount (either direction, any currency), and open_anzahlung while a bank line booked to the contact as an Anzahlung is still live; after a manual reclassification of that advance, pass overrideReason and the erasure runs with one audit event per bank line.',
      ctxSchema({ contactId: STR, idempotencyKey: STR, overrideReason: STR }, ['contactId', 'idempotencyKey']),
      (ctx, input) => anonymiseContact(ctx, input as never),
    ),
    // C00 US-C00.40: templates for new customers. `create_contact` copies one with `templateId`.
    ctxAction(
      'contact_templates',
      'read',
      'List the templates for new customers in the order they were made: id, name, the values each gives a new contact (terms, currency, language, segments and the like) and isDefault, true for the one the setting contacts.default_template names. Writes nothing.',
      ctxSchema(),
      (ctx) => listContactTemplates(ctx),
    ),
    ctxAction(
      'contact_template_save',
      'write:reversible:internal',
      'Create a template for new customers, or change one (templateId). values is the whole set: kind, defaultCurrency, paymentTermsDays with paymentTermsRule, lang, roles, segments, ledgerGroundingEnabled; a field left out or null is not in the template, and absent values keep what the template holds. fromContactId reads the same fields from a contact (never its name, address, email, MWST number, employer or notes), and values beside it win. A name is taken once (contact_template_name_taken), at most 80 characters, at most 100 templates. Contacts made earlier never change.',
      ctxSchema({ templateId: STR, name: STR, values: CONTACT_TEMPLATE_VALUES, fromContactId: STR, idempotencyKey: STR }),
      (ctx, input) => saveContactTemplate(ctx, input as never),
    ),
    ctxAction(
      'contact_template_delete',
      'write:final:erase',
      'Delete a template for new customers. The contacts made with it keep their values. The template contacts.default_template names is refused (contact_template_is_default): name another one or none first.',
      ctxSchema({ templateId: STR, idempotencyKey: STR }, ['templateId']),
      (ctx, input) => deleteContactTemplate(ctx, input as never),
    ),
    // D343 (C00 §2d): may this customer still order, and what do they owe and have on order.
    ctxAction(
      'contacts_standing',
      'read',
      'Darf dieser Kunde noch bestellen? (C00 US-C00.34): the block (scope, reason, by, at), activeUntil, pausedFrom and pausedTo, the remark, creditLimitMinor (whole Rappen in the base currency, null for none), state active|blocked|inactive|paused, overdueMinor (what is past its due day today, base currency, open credit notes on those invoices taken off; null when it cannot be read), and limitWaiting, a higher limit that waits for a second person (requestId). With documentType quote|order|invoice (and amountMinor, its gross amount in the base currency) newDocument answers what creating that document would be told now: reasons (customer_blocked, customer_inactive, customer_paused, customer_late, customer_over_limit, customer_limit_incomplete), needsReason (send overrideReason with the create; overrideReasons then lists what the company offers, setting contacts.override_reasons, and any words are kept) and refused (no reason helps here, contacts.override_standing). Ask it before you draft. With salesOrderId (a draft order of this customer, documentType order) newDocument answers what CONFIRMING that draft would be told: a reason already given for it since the block still counts, and contacts.block_reach decides whether a draft from before the block is reached. A merged contact answers as its survivor.',
      ctxSchema({ contactId: STR, documentType: { type: 'string', enum: ['quote', 'order', 'invoice'] }, amountMinor: { type: 'integer' }, salesOrderId: STR }, ['contactId']),
      (ctx, input) => customerStanding(ctx, input as never),
    ),
    ctxAction(
      'contacts_exposure',
      'read',
      'Was ein Kunde schuldet und bestellt hat, als eine Zahl (C00 US-C00.37): totalMinor in the base currency, gross, with its parts: owedMinor (open invoices, the figure customer_balance answers), parkedMinor (payments not allocated yet, negative), deliveredMinor (delivered, no issued invoice yet), orderedMinor (ordered, not delivered, no issued invoice yet) and aboveOrderMinor (what draft invoices made from an order bill above what that order counts: a dearer price, more pieces, a line of their own), each with its documents in items, orders and aboveOrder. An order that is partly or wholly invoiced counts only with what no issued invoice bills; any other draft does not count. A foreign order counts at the rate stored on it, one without a stored rate at the rate in force today; one without any rate or without a VAT to compute is named in notConverted, complete is false, and the total leaves it out. A merged contact answers as its survivor.',
      ctxSchema({ contactId: STR }, ['contactId']),
      (ctx, input) => customerExposure(ctx, input as never),
    ),
    aboutSomebody(ctxAction(
      'contacts_set_standing',
      'write:reversible:internal',
      'Sperre einen Kunden, beende oder pausiere ihn (C00 US-C00.34, US-C00.35): blockScope orders (no new orders), invoices (no new orders and invoices) or all (no new quotes either), with blockReason (required, at most 500 characters); null lifts the block, and blockReason then says why. activeUntil is the last day the customer takes new documents; pausedFrom and pausedTo are the first and last day of a pause; remark is a note beside them. A field left out stays, null clears it. Days are the book\'s calendar days (time.zone). A credit note, a payment, a reminder and a delivery are never stopped, and drafts stay. Who and when stand on the contact\'s timeline and in the audit trail. Refused: block_reason_required, contact_merged (names the survivor).',
      ctxSchema(
        {
          contactId: STR,
          blockScope: { type: ['string', 'null'], enum: ['orders', 'invoices', 'all', null] },
          blockReason: STR_OR_NULL,
          activeUntil: DAY_OR_NULL,
          pausedFrom: DAY_OR_NULL,
          pausedTo: DAY_OR_NULL,
          remark: STR_OR_NULL,
          idempotencyKey: STR,
        },
        ['contactId'],
      ),
      (ctx, input) => setCustomerStanding(ctx, input as never),
    )),
    aboutSomebody(ctxAction(
      'contacts_set_credit_limit',
      'write:reversible:internal',
      'Setze die Kreditlimite eines Kunden (C00 US-C00.38): limitMinor in whole Rappen of the base currency, null for no limit; without it the call is refused. It is in force at once. Under contacts.limit_approval = by_other a HIGHER limit (or none) waits as a request (waiting true, requestId) until another person agrees with contacts_decide_credit_limit, and the old one stays in force; a lower one is in force at once and withdraws a waiting request. What a person asked for is not an agent\'s to take back: while it waits, an agent\'s call is refused limit_request_waiting. contacts_exposure is what the limit is compared with; contacts.limit_notice decides whether a document over it is told or asks for a reason.',
      ctxSchema({ contactId: STR, limitMinor: { type: ['integer', 'null'] }, reason: STR, idempotencyKey: STR }, ['contactId']),
      (ctx, input) => setCreditLimit(ctx, input as never),
    )),
    aboutSomebody(ctxAction(
      'contacts_decide_credit_limit',
      'write:reversible:internal',
      'Nimm eine wartende höhere Kreditlimite an oder lehne sie ab (C00 US-C00.38): requestId (contacts_standing limitWaiting), decision accept or reject, an optional note. A person decides, never the one who asked (approval_by_submitter), an agent seat or a rule (agent_cannot_approve). A request already decided or withdrawn is refused limit_request_decided.',
      ctxSchema({ requestId: STR, decision: { type: 'string', enum: ['accept', 'reject'] }, note: STR, idempotencyKey: STR }, ['requestId', 'decision']),
      (ctx, input) => decideCreditLimit(ctx, input as never),
    )),
  ];
}
