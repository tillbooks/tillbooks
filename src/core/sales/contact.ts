/**
 * A09 contacts, EXTENDED by C00 into the CRM spine (companies + people, roles, tags, segments,
 * dedupe/merge, the OP5 activity log).
 *
 * A09 gave the financial core a flat customers/vendors master: the handful of facts a Swiss invoice
 * and its QR-bill consume (structured address, MWST number, default currency, payment terms). C00
 * EXTENDS that same row rather than forking it, adding a second orthogonal axis (`kind`
 * company|person), an employer link, free-text roles/segments, a language, a merge tombstone and the
 * per-contact E06 consent flag. There is still no ledger posting here: master data is not a financial
 * event, so a contact is mutable, archive is a soft flag, and a merge has zero financial effect (P3,
 * upheld by the absence of any `postEntry` call in this module and its siblings).
 *
 * Columns are snake_case, the verb surface is camelCase, and the two meet only in `mapContact`.
 * Creates accept an optional idempotencyKey (§H-IDEMPOTENT); every row stamps workspace_id
 * (§H-TENANT). The activity log, merge and anonymise verbs live in the sibling modules
 * `contactActivity.ts`, `contactMerge.ts` and `contactImport.ts` and reuse the helpers exported here.
 */

import { erasedContactRefusal } from './erasedContacts.js';
import { holdsTyped } from '../search/sqlFold.js';
import { guardCustomerPrices } from './customerPriceGuard.js';
import { contactExpectedProblem, contactExpectedShape } from './contactExpected.js';
import { wasContactErased } from './erasure.js';
import { parseTags } from './segmentLists.js';
import { headOfficeKindRefusal, headOfficeView } from './headOffice.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { settleRestoredPower } from '../data/restoredPowerSettled.js';
import { CURRENCIES } from '../setup/enums.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { judgeCustomer, overrideRefusal, passOf, standingRefusal } from './customerStanding.js';
import type { CustomerAsk, StandingPass } from './customerStanding.js';
import { getSetting } from '../settings/settings.js';
import { applySavedView } from '../customization/views.js';
import { beginOwnFields } from '../customization/ownValues.js';
import { firstDisallowedQrChar, qrAddressValueIssues } from './qrbill.js';
import { PAYMENT_TERMS_MAX_DAYS, isPaymentTermsDays, judgeTermsRule, termsRuleAnswer } from '../setup/paymentTerms.js';

/** The ESTV UID/MWST format an auditor checks verbatim (spec §6b, fixed). */
const VAT_NUMBER_RE = /^CHE-\d{3}\.\d{3}\.\d{3} MWST$/;
/** The bare UID core, without the MWST suffix, used by the free-text parser. */
const VAT_CORE_RE = /(CHE-\d{3}\.\d{3}\.\d{3})/;

const PARTY_ROLES: ReadonlySet<string> = new Set(['customer', 'vendor', 'both']);

/**
 * C00's `CONTACT_KIND`, the §H-ENUM single source of truth (spec §6b, fixed: the employer-link
 * validation and the merge FK re-point logic branch on it structurally, not as a preference).
 */
export const CONTACT_KINDS: readonly string[] = ['company', 'person'];
const CONTACT_KIND_SET: ReadonlySet<string> = new Set(CONTACT_KINDS);

/** The languages a contact's correspondence may be in (P11). de-CH/it-CH carry the region (§H-ENUM). */
const CONTACT_LANGS: ReadonlySet<string> = new Set(['de-CH', 'en', 'fr-CH', 'it-CH']);

/** Tag hygiene (US-C00.2): trimmed, at most 40 chars each, at most 50 per contact. */
const MAX_TAG_LEN = 40;
const MAX_TAGS_PER_CONTACT = 50;

export interface ContactAddress {
  street?: string;
  houseNo?: string;
  zip?: string;
  city?: string;
  country?: string;
}

export interface CreateContactInput {
  /** US-G00.10: the record's own fields by field key (`customization/ownValues.ts`). */
  customFields?: Record<string, unknown>;
  partyRole: string;
  name?: string;
  address?: ContactAddress;
  vatNumber?: string;
  email?: string;
  defaultCurrency?: string;
  /**
   * The contact's own Zahlungsfrist in days. ABSENT (or null) stores null: no terms of its own, so a
   * document falls due after the workspace default (D163). 0 is an explicit "due immediately".
   */
  paymentTermsDays?: number | null;
  /** A00 §12: how those days are counted (`days`, `month_end_days`, `days_month_end`). Absent is plain days. */
  paymentTermsRule?: string | null;
  description?: string;
  idempotencyKey?: string;
  // C00 CRM extension fields.
  kind?: string;
  companyContactId?: string;
  roles?: string[];
  segments?: string[];
  lang?: string;
  ledgerGroundingEnabled?: boolean;
  /** D346: true: an invoice to this customer needs their reference; false: never; null or absent: as the company decides. */
  requiresReference?: boolean | null;
}

export interface ContactPatch {
  partyRole?: string;
  name?: string;
  /** The address is one value: what is given replaces all of it, null or `{}` clears it. */
  address?: ContactAddress | null;
  /** Absent leaves the number and the address of the mail as stored, null clears them. */
  vatNumber?: string | null;
  email?: string | null;
  defaultCurrency?: string;
  /** Absent leaves the terms as stored; null clears them back to the workspace default (D163); 0 is "due immediately". */
  paymentTermsDays?: number | null;
  /** A00 §12: absent keeps the stored rule, null is plain days; cleared days clear it too. */
  paymentTermsRule?: string | null;
  // C00 CRM extension fields.
  kind?: string;
  companyContactId?: string | null;
  roles?: string[];
  segments?: string[];
  lang?: string | null;
  ledgerGroundingEnabled?: boolean;
  requiresReference?: boolean | null;
}

export interface ContactRow {
  id: string;
  workspace_id: string;
  party_role: string;
  name: string;
  address_street: string | null;
  address_house_no: string | null;
  address_zip: string | null;
  address_city: string | null;
  address_country: string | null;
  vat_number: string | null;
  email: string | null;
  default_currency: string;
  /** D163: null = no terms of its own (the workspace default applies), 0 = due immediately. */
  payment_terms_days: number | null;
  /** A00 §12: how those days are counted; null = plain days. */
  payment_terms_rule: string | null;
  archived: number;
  created_at: string;
  kind: string;
  company_contact_id: string | null;
  roles: string;
  segments: string;
  lang: string | null;
  merged_into_id: string | null;
  ledger_grounding_enabled: number;
  requires_reference?: number | null;
}

/** Parse a JSON array column into a string array, tolerant of a NULL or malformed value. */
export function mapContact(row: ContactRow) {
  const hasAddress =
    row.address_street !== null ||
    row.address_house_no !== null ||
    row.address_zip !== null ||
    row.address_city !== null ||
    row.address_country !== null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    partyRole: row.party_role,
    name: row.name,
    address: hasAddress
      ? {
          street: row.address_street,
          houseNo: row.address_house_no,
          zip: row.address_zip,
          city: row.address_city,
          country: row.address_country,
        }
      : null,
    vatNumber: row.vat_number,
    email: row.email,
    defaultCurrency: row.default_currency,
    paymentTermsDays: row.payment_terms_days,
    ...termsRuleAnswer('paymentTermsRule', row.payment_terms_rule),
    archived: row.archived === 1,
    createdAt: row.created_at,
    // C00 CRM extension fields.
    kind: row.kind,
    companyContactId: row.company_contact_id,
    roles: parseTags(row.roles),
    segments: parseTags(row.segments),
    lang: row.lang,
    mergedIntoId: row.merged_into_id,
    ledgerGroundingEnabled: row.ledger_grounding_enabled === 1,
    // D346: named only where somebody marked the customer; absent, the company's setting decides.
    ...(row.requires_reference != null ? { requiresReference: row.requires_reference === 1 } : {}),
  };
}

export function readContact(ctx: WorkspaceContext, contactId: string): ContactRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as ContactRow | undefined;
}

/**
 * Follow a merge tombstone to the surviving contact (US-C00.4). A merge chain (A merged into B,
 * B merged into C) resolves transitively so a read of A lands on C. Guarded against a cycle (which a
 * one-way `merged_into_id` cannot create, but a hand-edited database could) by a bounded walk.
 */
export function resolveMergeChain(ctx: WorkspaceContext, row: ContactRow): ContactRow {
  let current = row;
  const seen = new Set<string>([current.id]);
  while (current.merged_into_id !== null) {
    const next = readContact(ctx, current.merged_into_id);
    if (next === undefined || seen.has(next.id)) break;
    seen.add(next.id);
    current = next;
  }
  return current;
}

/** What a contact id resolves to once a merge tombstone is followed. */
export interface ResolvedContactRef {
  /** The live contact the id lands on. Equal to the id asked for when nothing was merged. */
  id: string;
  /** The live contact's display name, or null when the id names no row in this tenant. */
  name: string | null;
  /** The id the caller passed, when it was a tombstone. Null when nothing was redirected. */
  mergedFrom: string | null;
}

/**
 * THE ONE READ-SIDE RESOLVER for a contact id that an append-only row froze.
 *
 * A14 freezes `payment.counterparty_id` behind a DB immutability trigger (`payment_no_money_update`),
 * so a merge cannot re-point it and must not try: the fact that this money arrived from that row is
 * a fact, and rewriting it would be the destructive edit the ledger forbids. What DOES have to move
 * is every READ of it. Without that, a merged customer's balance and their aging bucket SPLIT across
 * the tombstone and the survivor: the survivor gets dunned while the customer's credit sits under an
 * id `list_contacts` deliberately hides, which is exactly the splitting C00 exists to end.
 *
 * It is ONE function on purpose. The chain walk was previously added to two of eight readers, which
 * is the shape of defect a shared resolver makes impossible: a ninth reader cannot be written without
 * reaching for this, and there is no second copy to forget.
 *
 * A missing row resolves to itself with a null name, which is what the LEFT JOINs it replaces already
 * reported: a read model never turns an unknown id into a rejection (§H-TENANT, a neighbour's ids
 * must not be probeable one call at a time).
 */
export function resolveContactRef(
  ctx: WorkspaceContext,
  contactId: string | null | undefined,
): ResolvedContactRef | null {
  if (contactId === null || contactId === undefined || contactId.length === 0) return null;
  const row = readContact(ctx, contactId);
  if (row === undefined) return { id: contactId, name: null, mergedFrom: null };
  const survivor = resolveMergeChain(ctx, row);
  return {
    id: survivor.id,
    name: survivor.name,
    mergedFrom: survivor.id === row.id ? null : row.id,
  };
}

/**
 * Every contact row that IS one identity: the named contact plus every tombstone that merged into it,
 * transitively. A merge consolidates a relationship onto one row and leaves the duplicates' personal
 * fields sitting in their own rows, so an erasure that only touched the row it was handed would leave
 * the duplicate's name, email and address behind (US-C00.6).
 *
 * Bounded by a seen-set, like `resolveMergeChain`: a one-way `merged_into_id` cannot make a cycle,
 * but a hand-edited database could.
 */
export function mergeIdentityRows(ctx: WorkspaceContext, rootId: string): string[] {
  const out: string[] = [rootId];
  const seen = new Set<string>([rootId]);
  for (let i = 0; i < out.length; i++) {
    const rows = ctx.store.db
      .prepare('SELECT id FROM contact WHERE workspace_id = ? AND merged_into_id = ?')
      .all(ctx.workspaceId, out[i]) as { id: string }[];
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row.id);
    }
  }
  return out;
}

/** The workspace setting that decides the currency of a new document (US-C00.10, D172). */
export const DOCUMENT_CURRENCY_SETTING = 'contacts.document_currency';

/**
 * US-C00.10 defect 6 (K2): THE ONE RESOLVER for the currency a new document takes when the caller named
 * none. Called by every create path that raises a document against a contact (A10 `createDocument`, so a
 * C02 quote too, and D03 `createSalesOrder`), so the three can never disagree.
 *
 * Under `contacts.document_currency` = `contact` (the default) it is the contact's own `defaultCurrency`:
 * a EUR supplier's documents start in EUR. Under `base` it is the workspace base currency, the behaviour
 * before K2. No contact, an unknown id, or a stored value outside the A06 list all fall back to the base
 * currency, so the answer is always a currency A06 can convert. A tombstone is read through its survivor
 * (`create_document` refuses one before it gets here; the resolver itself never refuses).
 *
 * A CHF book sees no change: every contact row carries `NOT NULL DEFAULT 'CHF'`, and `createContact`
 * stamps the base currency when none is given. FX is untouched: A06 converts at issue as before.
 */
export function documentCurrencyFor(ctx: WorkspaceContext, contactId: string | null | undefined): string {
  const base = baseCurrencyOf(ctx);
  if (typeof contactId !== 'string' || contactId.length === 0) return base;
  if (getSetting<string>(ctx, DOCUMENT_CURRENCY_SETTING) !== 'contact') return base;
  const row = readContact(ctx, contactId);
  if (row === undefined) return base;
  const currency = resolveMergeChain(ctx, row).default_currency;
  return CURRENCIES.has(currency) ? currency : base;
}

/** The longest override reason a document create keeps (the same bound as the bank line's). */
export const OVERRIDE_REASON_MAX = 500;

/**
 * US-C00.10 defect 8 (K2): may a NEW document be raised against this contact?
 *
 *  - a merge TOMBSTONE refuses `contact_merged` naming `survivorId`: a document frozen onto a retired id is
 *    the split the read-side resolver would have to paper over for the life of the row (the same refusal
 *    `record_payment` gives as `counterparty_merged`);
 *  - an ERASED contact refuses `contact_erased` (US-C00.6), except for a paper that corrects another;
 *  - an ARCHIVED contact warns (`contact_archived`, `warning: true`) and is accepted only with an
 *    `overrideReason` (D172, "warn, don't block"); the reason is recorded by
 *    `recordArchivedContactOverride` in the create's own transaction.
 *
 * A missing contact is not judged here: `validateReferences` already refused it as `invalid_reference`,
 * the same answer for a foreign id and a nonexistent one (§H-TENANT). Returns `null` to go ahead, the
 * trimmed reason when an archived contact is overridden, or the rejection.
 */
export function contactDocumentGuard(
  ctx: WorkspaceContext,
  contactId: string | null | undefined,
  overrideReason: unknown,
  about: ContactGuardAbout = {},
): ContactGuardPass | Result | null {
  if (typeof contactId !== 'string' || contactId.length === 0) return null;
  const row = readContact(ctx, contactId);
  if (row === undefined) return null;
  // US-C00.6: nothing new for an erased contact, and no reason opens it. First, so a merged one never names an erased survivor.
  const erased = about.erasedPasses === true ? null : erasedContactRefusal(ctx, contactId);
  if (erased !== null) return erased;
  if (row.merged_into_id !== null) {
    if (about.mergedPasses === true) return null;
    return err('contact_merged', {
      field: 'contactId',
      contactId,
      survivorId: resolveMergeChain(ctx, row).id,
    });
  }
  // D343 (C00 §2d): what a person decided about this customer, and what the book knows. Nothing said, nothing asked.
  let amountMinor: number | null = null;
  const verdict =
    about.ask === undefined
      ? null
      : judgeCustomer(ctx, contactId, {
          ...about.ask,
          moment: 'new',
          amount: () => {
            const added = (about.ask as ContactAsk).amount();
            amountMinor = added.minor;
            return added;
          },
        });
  const needs = verdict === null ? [] : [...verdict.stops, ...verdict.asks];
  const tells = verdict?.tells ?? [];
  const archived = row.archived === 1 && about.archivedPasses !== true;
  if (!archived && needs.length === 0 && tells.length === 0) return null;
  const reason = typeof overrideReason === 'string' ? overrideReason.trim() : '';
  if ((archived || needs.length > 0) && reason.length > OVERRIDE_REASON_MAX) {
    return err('invalid_input', { field: 'overrideReason', maxLength: OVERRIDE_REASON_MAX });
  }
  // What continues an older document answers for the archived contact on its own (K2), never for a block.
  const archivedReason = reason !== '' ? reason : (about.continuation ?? '');
  const closed = (verdict?.stops.length ?? 0) > 0 && overrideRefusal(ctx) !== null;
  if (needs.length > 0 && (reason === '' || closed)) {
    return standingRefusal(ctx, contactId, [...needs, ...(archived && archivedReason === '' ? [{ code: 'contact_archived' }] : [])], 'overrideReason');
  }
  if (archived && archivedReason === '') {
    return err('contact_archived', {
      field: 'contactId',
      contactId,
      warning: true,
      overrideWith: 'overrideReason',
    });
  }
  return {
    archivedOverride: archived ? archivedReason : null,
    standing: needs.length === 0 && tells.length === 0 ? null : passOf(needs, tells, needs.length > 0 ? reason : null, amountMinor),
  };
}

/** What the guard is asked beside the contact. */
type ContactAsk = Omit<CustomerAsk, 'moment'>;
export interface ContactGuardAbout {
  /** D343: the document that comes into being. Absent: only merged and archived are judged (a credit note). */
  ask?: ContactAsk;
  /** The engine's own reason on a document that continues another; it answers for an archived contact only. */
  continuation?: string;
  /** A caller that has never asked about an archived contact (a sales order, a re-pointed draft) keeps it that way. */
  archivedPasses?: boolean;
  /** A credit note or a delivery: it belongs to a paper that exists, so an erased contact passes (US-C00.6). */
  erasedPasses?: boolean;
  /** A caller that follows the merge itself, or has never asked (`convert_document`). */
  mergedPasses?: boolean;
}

/** The contact may be used: with the reasons to write down and the warnings to answer. */
export interface ContactGuardPass {
  archivedOverride: string | null;
  standing: StandingPass | null;
}

/**
 * Record an accepted `contact_archived` override (K2): the reason as a `note` on the contact's timeline
 * (who and when, the OP5 seam a person reads) and the act on the hash-chained audit trail. Runs inside the
 * create's transaction, so a rolled-back create records nothing, and an idempotent replay never runs it
 * twice (the replay returns the remembered answer without re-entering the create).
 */
export function recordArchivedContactOverride(
  ctx: WorkspaceContext,
  input: { contactId: string; documentId: string; reason: string; entityKind?: 'document' | 'sales_order' },
): void {
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO contact_activity (
         id, workspace_id, contact_id, deal_id, kind, body, occurred_at, user_id, created_at
       ) VALUES (?, ?, ?, NULL, 'note', ?, ?, ?, ?)`,
    )
    .run(
      ctx.ids.next('activity'),
      ctx.workspaceId,
      input.contactId,
      `${input.entityKind === 'sales_order' ? 'Auftrag' : 'Dokument'} ${input.documentId} für den archivierten Kontakt erstellt. Grund: ${input.reason}`,
      now,
      ctx.actor,
      now,
    );
  ctx.audit.record({
    entityKind: input.entityKind ?? 'document',
    entityId: input.documentId,
    action: 'contact_archived_override',
    actor: ctx.actor,
    at: now,
  });
}

/** Contacts naming `contactId` as their employer. The FK a merge re-points and an edit must respect. */
export function employeesOf(ctx: WorkspaceContext, contactId: string): string[] {
  return (
    ctx.store.db
      .prepare('SELECT id FROM contact WHERE workspace_id = ? AND company_contact_id = ?')
      .all(ctx.workspaceId, contactId) as { id: string }[]
  ).map((r) => r.id);
}

/** True once the address carries enough for a QR-bill (street, ZIP, town). */
function hasStructuredAddress(address: ContactAddress | undefined): boolean {
  return Boolean(address && address.street && address.zip && address.city);
}

/**
 * Reject a value that leaves the Swiss QR Code permitted character set (SIX IG v2.3 §4.1.1). This is
 * the INGRESS half of the injection guard: a contact's name and structured address ARE the QR-bill's
 * Ultimate Debtor block, and the email is the eBill `AltPmt` identifier, so a CR or an LF stored here
 * would later inject an SPC element and shift `Amt` into the guideline's open, pay-any-amount form.
 * `validateQrBill` and the encoder refuse it at the far end too; refusing it here means the bad row
 * never lands, so an operator learns at the point of typing instead of at the point of billing.
 */
function validateQrCharset(field: string, value: string | null | undefined): Result | null {
  if (value == null || value.length === 0) return null;
  const bad = firstDisallowedQrChar(value);
  if (bad === null) return null;
  return err('illegal_character', {
    field,
    codePoint: `U+${bad.codePoint.toString(16).toUpperCase().padStart(4, '0')}`,
    reason: 'outside the Swiss QR-bill character set (SIX IG v2.3 §4.1.1)',
  });
}

/** Every contact field that reaches the QR-bill payload, checked against §4.1.1. */
function validateContactCharset(input: {
  name?: string | undefined;
  address?: ContactAddress | undefined;
  email?: string | null | undefined;
}): Result | null {
  return (
    validateQrCharset('name', input.name) ??
    validateQrCharset('address.street', input.address?.street) ??
    validateQrCharset('address.houseNo', input.address?.houseNo) ??
    validateQrCharset('address.zip', input.address?.zip) ??
    validateQrCharset('address.city', input.address?.city) ??
    validateQrCharset('address.country', input.address?.country) ??
    validateQrCharset('email', input.email)
  );
}

/** The contact input's own name for each QR address element, so a refusal names the field typed. */
const CONTACT_FIELD_OF: Readonly<Record<string, string>> = {
  name: 'name',
  street: 'address.street',
  buildingNo: 'address.houseNo',
  postalCode: 'address.zip',
  town: 'address.city',
  country: 'address.country',
};

/**
 * The QR-bill's value rules over a contact's address, from the ONE chokepoint `validateQrBill` uses
 * (`qrAddressValueIssues`, critic phase0-installable r1, P0.4e-6): the address IS the Ultimate Debtor
 * block, so a country that is not ISO alpha-2 (`invalid_country`) or an element over its IG maximum
 * (`field_too_long`) is refused where it is typed. Only the elements present are judged: a contact may
 * keep a partial address, it just gets no payment part until it is complete. The contact NAME is the
 * debtor name (IG maximum 70) and is judged too (critic r2, R2-2b). Both `create_contact` (and so
 * `import_contacts`, which refuses the whole file on the first bad row) and `update_contact` run it.
 */
function validateContactQrValues(input: { name?: string | undefined; address?: ContactAddress | undefined }): Result | null {
  const address = input.address ?? undefined;
  const issue = qrAddressValueIssues({
    name: input.name,
    ...(address !== undefined && address !== null
      ? { street: address.street, buildingNo: address.houseNo, postalCode: address.zip, town: address.city, country: address.country }
      : {}),
  })[0];
  if (issue === undefined) return null;
  const field = CONTACT_FIELD_OF[issue.field] ?? issue.field;
  if (issue.reason === 'not_iso_3166') return err('invalid_country', { field, country: address?.country, expected: 'ISO 3166-1 alpha-2, e.g. CH' });
  return err('field_too_long', { field, max: issue.max });
}

/** Validate the scalar contact fields shared by create and update. Returns the first rejection. */
function validateContactFields(input: {
  name?: string | undefined;
  vatNumber?: string | null | undefined;
  defaultCurrency?: string | undefined;
  paymentTermsDays?: number | null | undefined;
  kind?: string | undefined;
  lang?: string | null | undefined;
}): Result | null {
  if (input.name !== undefined && input.name.trim().length === 0) {
    return err('invalid_input', { field: 'name' });
  }
  if (input.vatNumber !== undefined && input.vatNumber !== null && !VAT_NUMBER_RE.test(input.vatNumber)) {
    return err('invalid_vat_number', { expected: 'CHE-###.###.### MWST' });
  }
  if (input.defaultCurrency !== undefined && !CURRENCIES.has(input.defaultCurrency)) {
    return err('invalid_currency', { defaultCurrency: input.defaultCurrency });
  }
  // null is a value here (D163: "no terms of its own"), so only a number is range-checked: a whole
  // number of days from 0 to 365, the same bound as the workspace default (critic M1).
  if (
    input.paymentTermsDays !== undefined &&
    input.paymentTermsDays !== null &&
    !isPaymentTermsDays(input.paymentTermsDays)
  ) {
    return err('invalid_payment_terms_days', {
      field: 'paymentTermsDays',
      paymentTermsDays: input.paymentTermsDays,
      min: 0,
      max: PAYMENT_TERMS_MAX_DAYS,
    });
  }
  if (input.kind !== undefined && !CONTACT_KIND_SET.has(input.kind)) {
    return err('invalid_contact_kind', { kind: input.kind, allowed: [...CONTACT_KINDS] });
  }
  if (input.lang !== undefined && input.lang !== null && !CONTACT_LANGS.has(input.lang)) {
    return err('invalid_lang', { lang: input.lang });
  }
  return null;
}

/**
 * Whether `create_contact` would refuse these values, judged without a contact: the rules a template's values are held
 * to when it is saved and again when they are copied (US-C00.40, `./contactTemplates.ts`).
 */
export function refuseContactValues(
  values: Pick<CreateContactInput, 'defaultCurrency' | 'paymentTermsDays' | 'paymentTermsRule' | 'kind' | 'lang' | 'roles' | 'segments' | 'ledgerGroundingEnabled'>,
): Err | null {
  const invalid = validateContactFields(values);
  if (invalid !== null) return invalid as Err;
  const terms = judgeTermsRule('paymentTermsRule', { days: values.paymentTermsDays, rule: values.paymentTermsRule }, { days: null });
  if ('refusal' in terms) return terms.refusal;
  for (const field of ['roles', 'segments'] as const) {
    if (values[field] === undefined) continue;
    if (!Array.isArray(values[field])) return err('invalid_input', { field });
    const tags = normalizeTags(field, values[field]);
    if (isRejection(tags)) return tags as Err;
  }
  if (values.ledgerGroundingEnabled !== undefined && typeof values.ledgerGroundingEnabled !== 'boolean') return err('invalid_input', { field: 'ledgerGroundingEnabled' });
  return null;
}

/**
 * The employer link (US-C00.1), TOTAL rather than one-shot.
 *
 * A `company_contact_id` must reference an existing contact in THIS tenant (§H-TENANT) whose `kind`
 * is `company`, and only a PERSON may name one. Three rules, and each one was a hole:
 *
 *  - a person cannot be an employer (this was the only rule enforced);
 *  - a company cannot HAVE an employer, so the org tree is one level and a cycle (two companies each
 *    other's employer) is unreachable by construction rather than checked for;
 *  - a merge TOMBSTONE cannot be an employer, or the link points at a row `list_contacts` hides and
 *    the drawer's Personen section names a company nobody can open.
 *
 * `subjectKind` is the kind the contact will HAVE after the write, not the kind it has now: a patch
 * that sets `kind` and `companyContactId` in one call has to be judged on its result.
 */
function validateEmployer(
  ctx: WorkspaceContext,
  companyContactId: string | null | undefined,
  subjectKind: string,
): Result | null {
  if (companyContactId === undefined || companyContactId === null || companyContactId.length === 0) return null;
  if (subjectKind === 'company') {
    return err('employer_only_on_person', { companyContactId, kind: subjectKind });
  }
  const employer = readContact(ctx, companyContactId);
  if (employer === undefined) return err('not_found', { companyContactId });
  if (employer.merged_into_id !== null) {
    return err('employer_merged', {
      companyContactId,
      survivorId: resolveMergeChain(ctx, employer).id,
    });
  }
  if (employer.kind !== 'company') return err('employer_must_be_company', { companyContactId });
  return null;
}

/**
 * Normalise a tag list (US-C00.2): trim, drop the empties, dedupe (case-preserving, keeping the first
 * spelling seen), and enforce the length limits. Returns the clean list, or a rejection Result.
 */
export function normalizeTags(field: string, values: string[] | undefined): string[] | Result {
  if (values === undefined) return [];
  // A text is iterable too: «partner» would be stored as seven one-letter tags over the list that was there.
  if (!Array.isArray(values)) return err('invalid_input', { field });
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') return err('invalid_input', { field });
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length > MAX_TAG_LEN) return err('tag_too_long', { field, tag: trimmed, max: MAX_TAG_LEN });
    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(trimmed);
  }
  if (out.length > MAX_TAGS_PER_CONTACT) return err('too_many_tags', { field, max: MAX_TAGS_PER_CONTACT });
  return out;
}

function isRejection(value: string[] | Result): value is Result {
  return !Array.isArray(value);
}

/**
 * "Bahnhofstrasse 12 a" into the street and the house number. One pattern did this, `^(.+?)\s+(\d+\s*[a-zA-Z]?)$`,
 * and tried every position as the end of the street: 20,000 blanks and a "!" held the process for a quarter of a second,
 * ten rows of an import for seconds (D361). The house number is now looked for from the start of a run of blanks only,
 * which reads the text once, and the street is what stands before it. Same answer for every text: a street is never
 * empty and never runs over a line break. `part` is trimmed by the caller.
 */
export function streetAndHouseNo(part: string): { street: string; houseNo: string } | null {
  const tail = /(?<!\s)\s+(\d+\s*[a-zA-Z]?)$/.exec(part);
  if (!tail || tail.index === 0) return null;
  const street = part.slice(0, tail.index);
  if (/[\n\r\u2028\u2029]/.test(street)) return null;
  return { street, houseNo: tail[1] ?? '' };
}

/**
 * US-A09.4: parse a free-text customer description into structured fields. The name is the first
 * comma-part (stripped of a leading "Kunde "/"Kundin " label); the rest are classified by shape into
 * VAT number, ZIP + town, payment terms, or street + house number.
 */
export function parseContactDescription(text: string): {
  name?: string;
  address?: ContactAddress;
  vatNumber?: string;
  paymentTermsDays?: number;
} {
  const parts = text
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return {};

  const address: ContactAddress = {};
  const parsed: { name?: string; address?: ContactAddress; vatNumber?: string; paymentTermsDays?: number } = {};

  const name = (parts[0] ?? '').replace(/^(Kundin|Kunde)\s+/i, '').trim();
  if (name.length > 0) parsed.name = name;

  for (const part of parts.slice(1)) {
    const vat = part.match(VAT_CORE_RE);
    if (vat) {
      parsed.vatNumber = `${vat[1]} MWST`;
      continue;
    }
    // The town starts where the blanks end: without that mark the pattern tried every blank as the first letter of the
    // town and read to the next line break each time, the square of the length (D361).
    const zipCity = part.match(/^(\d{4})\s+(?!\s)(.+)$/);
    if (zipCity) {
      address.zip = zipCity[1] ?? '';
      address.city = (zipCity[2] ?? '').trim();
      continue;
    }
    // The number starts where a run of digits starts: begun in the middle of a long run, the pattern tried every
    // digit again and took the square of its length (20,000 digits held the process half a second, D361).
    const terms = part.match(/(?<!\d)(\d+)\s*Tage/i);
    if (terms) {
      parsed.paymentTermsDays = Number(terms[1]);
      continue;
    }
    const streetHouse = streetAndHouseNo(part);
    if (streetHouse) {
      address.street = streetHouse.street.trim();
      address.houseNo = streetHouse.houseNo.replace(/\s+/g, '');
      continue;
    }
  }

  if (address.street !== undefined || address.zip !== undefined || address.city !== undefined) {
    address.country = address.country ?? 'CH';
    parsed.address = address;
  }
  return parsed;
}

/** How hard an invoice without the customer's reference is asked about (D346, `issueChecks.ts`). */
export const REFERENCE_REQUIRED_SETTING = 'invoices.reference_required';

const mark = (value: boolean | null | undefined): number | null => (value == null ? null : value ? 1 : 0);

/**
 * D346: a mark TILL does not read yet is refused with the setting that reads it, never stored in silence. Clearing one, or
 * sending back what is stored, is always fine.
 */
function referenceMarkRefusal(ctx: WorkspaceContext, value: unknown, stored: number | null): Result | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') return err('invalid_input', { field: 'requiresReference' });
  if (mark(value) === stored || getSetting<string>(ctx, REFERENCE_REQUIRED_SETTING) !== 'off') return null;
  return err('setting_off', { field: 'requiresReference', setting: REFERENCE_REQUIRED_SETTING, reason: 'the company does not ask for a reference: choose warn, reason or refuse there first' });
}

export function createContact(ctx: WorkspaceContext, input: CreateContactInput): Result {
  if (!PARTY_ROLES.has(input.partyRole)) {
    return err('invalid_party_role', { field: 'partyRole', partyRole: input.partyRole, allowed: [...PARTY_ROLES] });
  }

  let name = input.name;
  let address = input.address;
  let vatNumber = input.vatNumber;
  let paymentTermsDays = input.paymentTermsDays;

  // US-A09.4: fall back to the free-text parse only when a structured name is absent.
  if ((name === undefined || name.trim().length === 0) && typeof input.description === 'string') {
    const parsed = parseContactDescription(input.description);
    name = name ?? parsed.name;
    address = address ?? parsed.address;
    vatNumber = vatNumber ?? parsed.vatNumber;
    paymentTermsDays = paymentTermsDays ?? parsed.paymentTermsDays;
  }

  if (name === undefined || name.trim().length === 0) {
    return err('invalid_input', { field: 'name' });
  }
  const invalid = validateContactFields({
    name,
    vatNumber,
    defaultCurrency: input.defaultCurrency,
    paymentTermsDays,
    kind: input.kind,
    lang: input.lang,
  });
  if (invalid) return invalid;
  const terms = judgeTermsRule('paymentTermsRule', { days: paymentTermsDays, rule: input.paymentTermsRule }, { days: null });
  if ('refusal' in terms) return terms.refusal;
  // Runs on the RESOLVED values, so the free-text parse (US-A09.4) cannot smuggle an illegal
  // character in behind the structured path.
  const illegal = validateContactCharset({ name, ...(address !== undefined ? { address } : {}), email: input.email });
  if (illegal) return illegal;
  // The QR-bill's value rules, on the RESOLVED values too (critic r2, R2-2): a customer created with a
  // country or a length the payment part refuses used to issue silently without one.
  const outOfRule = validateContactQrValues({ name, ...(address !== undefined ? { address } : {}) });
  if (outOfRule) return outOfRule;

  const kind = input.kind ?? 'company';
  // A person may name an employer; a company never does (US-C00.1). The employer must itself be a
  // live company that exists in this tenant.
  const employerBad = validateEmployer(ctx, input.companyContactId, kind);
  if (employerBad) return employerBad;

  const roles = normalizeTags('roles', input.roles);
  if (isRejection(roles)) return roles;
  const segments = normalizeTags('segments', input.segments);
  if (isRejection(segments)) return segments;
  const markBad = referenceMarkRefusal(ctx, input.requiresReference, null);
  if (markBad) return markBad;

  const run = (): Result => {
    const own = beginOwnFields(ctx, 'contact', input.customFields);
    if (!own.ok) return own;
    const id = ctx.ids.next('contact');
    ctx.store.db
      .prepare(
        `INSERT INTO contact (
           id, workspace_id, party_role, name,
           address_street, address_house_no, address_zip, address_city, address_country,
           vat_number, email, default_currency, payment_terms_days, created_at,
           kind, company_contact_id, roles, segments, lang, ledger_grounding_enabled, payment_terms_rule, requires_reference
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        input.partyRole,
        name.trim(),
        address?.street ?? null,
        address?.houseNo ?? null,
        address?.zip ?? null,
        address?.city ?? null,
        address?.country ?? null,
        vatNumber ?? null,
        input.email ?? null,
        // §H-FX. Resolved from `workspace.base_currency`, not written as a literal. This column is a
        // SEED: it is the currency the documents raised against this party inherit, so a franc
        // stamped into a EUR book here is wrong once now and wrong again on every invoice afterwards.
        // The column's own `DEFAULT 'CHF'` never applies (this statement always names the column).
        input.defaultCurrency ?? baseCurrencyOf(ctx),
        // D163: no terms given stores NULL ("the workspace default applies"), never 0, which is the
        // explicit "due immediately". Until generation 10 this wrote 0 for both.
        paymentTermsDays ?? null,
        ctx.clock.now(),
        kind,
        input.companyContactId ?? null,
        JSON.stringify(roles),
        JSON.stringify(segments),
        input.lang ?? null,
        input.ledgerGroundingEnabled === true ? 1 : 0,
        terms.write ?? null,
        mark(input.requiresReference),
      );
    own.store(id);
    const contact = mapContact(readContact(ctx, id) as ContactRow);
    return ok({ contact, ...(hasStructuredAddress(address) ? {} : { warning: 'needs_structured_address' }), ...own.told });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_contact', run);
  }
  return ctx.store.tx(run);
}

const ADDRESS_FIELDS = ['street', 'houseNo', 'zip', 'city', 'country'];

/** A group that names an address field, or one that names nothing at all. */
function isAddressGroup(address: unknown): boolean {
  if (typeof address !== 'object' || address === null || Array.isArray(address)) return false;
  const keys = Object.keys(address);
  return keys.length === 0 || keys.some((key) => ADDRESS_FIELDS.includes(key));
}

export interface UpdateContactInput {
  contactId: string;
  patch: ContactPatch;
  /** The values the caller saw, by field name (`contactExpected.ts`). Absent: nothing is compared. */
  expected?: unknown;
}

/** What a change is refused for whatever it changes, under the lock of the write and for a draft before it is filed: an erased contact, a merged one, and `expected`. */
export function updateContactProblem(ctx: WorkspaceContext, input: UpdateContactInput): Err | null {
  // A TOMBSTONE IS NOT EDITABLE, and this refuses rather than redirects on purpose. `getContact`
  // redirects a READ to the survivor because a read cannot damage the row it lands on. A patch sets
  // fields absolutely, and the name and address it would set are the Ultimate Debtor block of every
  // invoice the survivor carries: silently applying an edit meant for the retired duplicate to a
  // different, live party is worse than naming the id the caller should have used (US-C00.4).
  const row = typeof input.contactId === 'string' ? readContact(ctx, input.contactId) : undefined;
  if (row !== undefined && row.merged_into_id !== null) {
    return err('contact_merged', {
      contactId: input.contactId,
      survivorId: resolveMergeChain(ctx, row).id,
    });
  }
  // An erased person stays erased: a form or an agent that read the contact before would write the name back.
  if (typeof input.contactId === 'string' && wasContactErased(ctx, input.contactId)) return err('contact_erased', { contactId: input.contactId });
  const shape = contactExpectedShape(input.expected);
  if (shape || input.expected === undefined) return shape;
  if (row === undefined) return err('not_found', { contactId: input.contactId });
  return contactExpectedProblem(input.contactId, input.expected, mapContact(row), (input.patch ?? {}) as Record<string, unknown>);
}

/** One immediate transaction, as `updateItem`: the comparison, every check and the write see one state of the book. */
export function updateContact(ctx: WorkspaceContext, input: UpdateContactInput): Result {
  return ctx.store.tx(() => updateContactUnderLock(ctx, input));
}

function updateContactUnderLock(ctx: WorkspaceContext, input: UpdateContactInput): Result {
  const existing = readContact(ctx, input.contactId);
  if (existing === undefined) return err('not_found', { contactId: input.contactId });
  const refused = updateContactProblem(ctx, input);
  if (refused) return refused;

  // The address is set as a whole, so a form nobody can read would empty the stored one. An empty group and null empty it.
  if (input.patch?.address !== undefined && input.patch.address !== null && !isAddressGroup(input.patch.address)) {
    return err('invalid_input', { field: 'patch.address', reason: 'address is a group of fields: street, houseNo, zip, city, country. The stored address is unchanged.' });
  }
  const { address: givenAddress, ...given } = input.patch ?? {};
  const patch: ContactPatch & { address?: ContactAddress } = { ...given, ...(givenAddress === undefined ? {} : { address: givenAddress ?? {} }) };
  if (patch.partyRole !== undefined && !PARTY_ROLES.has(patch.partyRole)) {
    return err('invalid_party_role', { field: 'partyRole', partyRole: patch.partyRole, allowed: [...PARTY_ROLES] });
  }
  const invalid = validateContactFields(patch);
  if (invalid) return invalid;
  const terms = judgeTermsRule('paymentTermsRule', { days: patch.paymentTermsDays, rule: patch.paymentTermsRule }, { days: existing.payment_terms_days });
  if ('refusal' in terms) return terms.refusal;
  const illegal = validateContactCharset(patch);
  if (illegal) return illegal;
  const outOfRule = validateContactQrValues({ name: patch.name, address: patch.address });
  if (outOfRule) return outOfRule;

  const nextKind = patch.kind ?? existing.kind;
  // A company that employs people cannot become a person: `validateEmployer` checked the employer's
  // kind at LINK time only, so this was the same invariant reachable from the other end, one call
  // later, with the link already written (US-C00.1).
  if (nextKind === 'person' && existing.kind === 'company') {
    const employees = employeesOf(ctx, input.contactId);
    if (employees.length > 0) {
      return err('employer_must_be_company', {
        contactId: input.contactId,
        reason: 'has_employees',
        employeeCount: employees.length,
      });
    }
    const related = headOfficeKindRefusal(ctx, input.contactId);
    if (related !== null) return related;
  }

  // A contact may not become its own employer, and a re-pointed employer must still be a live company.
  // Judged on the EFFECTIVE link after the patch, not on the patch alone: `{kind:'company'}` with no
  // `companyContactId` in it would otherwise turn a linked person into a company that has an employer.
  const nextEmployer =
    patch.companyContactId !== undefined ? patch.companyContactId : existing.company_contact_id;
  if (nextEmployer !== null && nextEmployer.length > 0) {
    if (nextEmployer === input.contactId) {
      return err('employer_must_be_company', { companyContactId: nextEmployer });
    }
    const employerBad = validateEmployer(ctx, nextEmployer, nextKind);
    if (employerBad) return employerBad;
  }

  const markBad = referenceMarkRefusal(ctx, patch.requiresReference, existing.requires_reference ?? null);
  if (markBad) return markBad;

  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const push = (col: string, value: string | number | null): void => {
    sets.push(`${col} = ?`);
    params.push(value);
  };
  if (patch.partyRole !== undefined) push('party_role', patch.partyRole);
  if (patch.name !== undefined) push('name', patch.name.trim());
  if (patch.address !== undefined) {
    push('address_street', patch.address.street ?? null);
    push('address_house_no', patch.address.houseNo ?? null);
    push('address_zip', patch.address.zip ?? null);
    push('address_city', patch.address.city ?? null);
    push('address_country', patch.address.country ?? null);
  }
  if (patch.vatNumber !== undefined) push('vat_number', patch.vatNumber);
  if (patch.email !== undefined) push('email', patch.email);
  if (patch.defaultCurrency !== undefined) push('default_currency', patch.defaultCurrency);
  if (patch.paymentTermsDays !== undefined) push('payment_terms_days', patch.paymentTermsDays);
  if (terms.write !== undefined) push('payment_terms_rule', terms.write);
  if (patch.kind !== undefined) push('kind', patch.kind);
  if (patch.companyContactId !== undefined) push('company_contact_id', patch.companyContactId);
  if (patch.lang !== undefined) push('lang', patch.lang);
  if (patch.ledgerGroundingEnabled !== undefined) {
    push('ledger_grounding_enabled', patch.ledgerGroundingEnabled === true ? 1 : 0);
  }
  if (patch.requiresReference !== undefined) push('requires_reference', mark(patch.requiresReference));
  if (patch.roles !== undefined) {
    const roles = normalizeTags('roles', patch.roles);
    if (isRejection(roles)) return roles;
    push('roles', JSON.stringify(roles));
  }
  let nextSegments: string[] | undefined;
  if (patch.segments !== undefined) {
    const segments = normalizeTags('segments', patch.segments);
    if (isRejection(segments)) return segments;
    push('segments', JSON.stringify(segments));
    nextSegments = segments;
  }

  const write = (): Result => {
    if (sets.length > 0) {
      ctx.store.db
        .prepare(`UPDATE contact SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`)
        .run(...params, ctx.workspaceId, input.contactId);
    }
    if (patch.ledgerGroundingEnabled !== undefined) {
      settleRestoredPower(ctx, 'grounding', input.contactId, () => (patch.ledgerGroundingEnabled === true ? 'on' : 'left_off'));
      // What the agent may read of the books for this contact is a right: who gave or took it stays on record.
      ctx.audit.record({ entityKind: 'contact', entityId: input.contactId, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
    }
    return ok({ contact: mapContact(readContact(ctx, input.contactId) as ContactRow) });
  };
  // A segment with a price list decides what the customer pays (items.price.approval).
  return nextSegments === undefined ? ctx.store.tx(write) : guardCustomerPrices(ctx, { contactId: input.contactId, segments: nextSegments }, write);
}

/**
 * `contacts_tag` (US-C00.2): merge role/segment values into the json arrays, deduplicated and
 * case-preserving. Unlike `updateContact`, which sets the arrays absolutely, this UNIONS the new
 * values into the existing set, which is what a "tag this contact" gesture means. Naturally
 * idempotent (a set union), and it still carries a key so the conformance gate holds it to §H-IDEMPOTENT.
 *
 * A TOMBSTONE REDIRECTS to the survivor, where `updateContact` refuses, and the line between them is
 * additive versus absolute. A tag is a union: landing it on the survivor adds a value and destroys
 * none, exactly as `logActivity` lands a note on the survivor. A patch replaces, so it has to name
 * the row it means. Tagging the tombstone itself would write to a row no list ever shows.
 */
export function tagContact(
  ctx: WorkspaceContext,
  input: { contactId: string; roles?: string[]; segments?: string[]; idempotencyKey?: string },
): Result {
  const named = readContact(ctx, input.contactId);
  if (named === undefined) return err('not_found', { contactId: input.contactId });
  const existing = resolveMergeChain(ctx, named);
  const contactId = existing.id;

  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  const run = (): Result => {
    const sets: string[] = [];
    const params: string[] = [];
    if (input.roles !== undefined) {
      const merged = normalizeTags('roles', [...parseTags(existing.roles), ...input.roles]);
      if (isRejection(merged)) return merged;
      sets.push('roles = ?');
      params.push(JSON.stringify(merged));
    }
    if (input.segments !== undefined) {
      const merged = normalizeTags('segments', [...parseTags(existing.segments), ...input.segments]);
      if (isRejection(merged)) return merged;
      sets.push('segments = ?');
      params.push(JSON.stringify(merged));
    }
    if (sets.length > 0) {
      ctx.store.db
        .prepare(`UPDATE contact SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`)
        .run(...params, ctx.workspaceId, contactId);
    }
    const contact = mapContact(readContact(ctx, contactId) as ContactRow);
    return contactId === input.contactId
      ? ok({ contact })
      : ok({ contact, mergedFrom: input.contactId });
  };

  const write = (): Result => (key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'contacts_tag', run) : run());
  // A segment with a price list decides what the customer pays (items.price.approval). Around the memo, so a refusal
  // rolls it back and is never remembered under the key; a replay of a done tag writes nothing and answers what it did.
  const tags = input.segments === undefined ? undefined : normalizeTags('segments', [...parseTags(existing.segments), ...input.segments]);
  return tags === undefined || isRejection(tags) ? write() : guardCustomerPrices(ctx, { contactId, segments: tags }, write);
}

export function archiveContact(ctx: WorkspaceContext, input: { contactId: string }): Result {
  const result = ctx.store.db
    .prepare('UPDATE contact SET archived = 1 WHERE workspace_id = ? AND id = ?')
    .run(ctx.workspaceId, input.contactId);
  if (result.changes === 0) return err('not_found', { contactId: input.contactId });
  return ok({ contact: mapContact(readContact(ctx, input.contactId) as ContactRow) });
}

export function unarchiveContact(ctx: WorkspaceContext, input: { contactId: string }): Result {
  const result = ctx.store.db
    .prepare('UPDATE contact SET archived = 0 WHERE workspace_id = ? AND id = ?')
    .run(ctx.workspaceId, input.contactId);
  if (result.changes === 0) return err('not_found', { contactId: input.contactId });
  return ok({ contact: mapContact(readContact(ctx, input.contactId) as ContactRow) });
}

/**
 * Read one contact, following a merge chain transitively (US-C00.4): a read of a tombstone lands on
 * the survivor and reports `mergedFrom` so a caller (and the Studio) can say the id it asked for was
 * redirected.
 */
export function getContact(ctx: WorkspaceContext, input: { contactId: string }): Result {
  const row = readContact(ctx, input.contactId);
  if (row === undefined) return err('not_found', { contactId: input.contactId });
  const resolved = resolveMergeChain(ctx, row);
  // An erased person keeps the row: a form that holds something typed about them lets it go.
  const erased = wasContactErased(ctx, row.id) ? { erased: true } : {};
  if (resolved.id !== row.id) {
    return ok({ contact: mapContact(resolved), ...headOfficeView(ctx, resolved.id), mergedFrom: row.id, ...erased });
  }
  return ok({ contact: mapContact(resolved), ...headOfficeView(ctx, resolved.id), ...erased });
}

export function listContacts(
  ctx: WorkspaceContext,
  filter: {
    query?: string;
    partyRole?: string;
    includeArchived?: boolean;
    kind?: string;
    segment?: string;
    role?: string;
    savedViewId?: string;
  } = {},
): Result {
  // The G00 seam, one unconditional call, exactly as `listDocuments` makes it (F5 retrofit: the
  // `contact` kind could store views that no verb applied). The view's filters merge UNDER the
  // caller's explicit ones, so an explicit filter always wins.
  const viewed = applySavedView(ctx, 'contact', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;
  // Tombstones (a set `merged_into_id`) never appear in a list: the survivor already carries their
  // history, and a merged-away row in a picker is exactly the confusion the merge was meant to end.
  const clauses = ['workspace_id = ?', 'merged_into_id IS NULL'];
  const params: string[] = [ctx.workspaceId];
  if (!filter.includeArchived) clauses.push('archived = 0');
  if (filter.partyRole !== undefined) {
    clauses.push('party_role = ?');
    params.push(filter.partyRole);
  }
  if (filter.kind !== undefined) {
    clauses.push('kind = ?');
    params.push(filter.kind);
  }
  // Segment and role are membership tests over the JSON arrays. A LIKE on the serialised array is a
  // pragmatic filter for the local-first store (no JSON1 dependency); the exact membership is
  // re-checked in the mapper below so a substring collision cannot leak a wrong row.
  if (filter.segment !== undefined) {
    clauses.push('segments LIKE ?');
    params.push(`%${JSON.stringify(filter.segment).slice(1, -1)}%`);
  }
  if (filter.role !== undefined) {
    clauses.push('roles LIKE ?');
    params.push(`%${JSON.stringify(filter.role).slice(1, -1)}%`);
  }
  if (filter.query !== undefined && filter.query.length > 0) {
    clauses.push(holdsTyped(['name', 'vat_number', 'email']));
    params.push(filter.query, filter.query, filter.query);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM contact WHERE ${clauses.join(' AND ')} ORDER BY name`)
    .all(...params) as ContactRow[];
  let contacts = rows.map(mapContact);
  // Exact membership, so a `LIKE '%newsletter%'` cannot return a contact tagged 'newsletter_paused'.
  if (filter.segment !== undefined) {
    contacts = contacts.filter((c) => c.segments.includes(filter.segment as string));
  }
  if (filter.role !== undefined) {
    contacts = contacts.filter((c) => c.roles.includes(filter.role as string));
  }
  return ok({ contacts });
}
