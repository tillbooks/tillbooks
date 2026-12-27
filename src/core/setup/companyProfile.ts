/**
 * A00 creditor profile and profile read.
 *
 * A QR-bill (A11) needs a creditor with a structured address and an IBAN. A00 validates and stores;
 * A11 renders. The values are freely entered, but the IBAN validation rule and the structured-address
 * requirement are compliance-fixed (§6b).
 *
 * STRUCTURED-ONLY IS ALREADY IN FORCE; it is NOT a pending deadline. This header used to say
 * "mandatory from 30 Sep 2026", which was wrong twice over: the QR-bill scheme has no 2026 milestone
 * for addresses, and 2026-09-30 is a payments-side pain.001 cutoff that drifted in from the spec text
 * (A09 §3 and the research table already carry that correction). SIX retired the combined address
 * with IG QR-bill v2.3, in force since 21.11.2025, which is exactly what `core/sales/qrbill.ts` is
 * pinned to. The two files now agree.
 *
 * Primary source (fetched 2026-07-25):
 *  - "Swiss Implementation Guidelines for the QR-bill: Documentation of changes between versions 2.2
 *    and 2.3", cover page, verbatim: `Version 2.3, valid from 21 November 2025`
 *    (six-group.com/dam/download/banking-services/standardization/qr-bill/ig-qr-bill-delta-guide-v2.3-en.pdf)
 *  - Same document, ch. 4.2.2 "Data elements in the QR-bill", p. 8 of 9, verbatim:
 *    `Removal of address type "K": Combined address fields.`
 *  - Same document, ch. 4.3.1 "Use of address information", p. 9 of 9, verbatim (the struck-out
 *    combined-fields alternative elided at the ellipsis):
 *    `The address of the parties involved ... can only be delivered in a structured way`
 *  - six-group.com/.../payment-standardization/standards/qr-bill.html, verbatim:
 *    `Entry into force date: Nov 21, 2025`
 *
 * DELIBERATELY NOT a date constant, unlike `QR_IBAN_CHF_ONLY_FROM` in `core/sales/invoice.ts`. That
 * one needs a boundary because the v2.4 CHF-only rule bites in the FUTURE and both currencies stay
 * representable either side of it. This rule is already current AND the combined form is not
 * representable in TILL at all: `QrStructuredAddress` is the only address type in the codebase and
 * `addressLines` emits a literal `S`. A cutover constant here would gate nothing.
 *
 * EITHER KIND OF IBAN (M-2). Per the SIX Implementation Guidelines the reference type follows from
 * the IBAN and the two are mutually exclusive: a QR reference (QRR) may be used ONLY with a QR-IBAN,
 * whose QR-IID falls in the reserved range 30000-31999, and the Structured Creditor Reference (SCOR,
 * ISO 11649) may be used ONLY with a plain IBAN. Both are fully valid QR-bills. This verb used to
 * refuse anything that was not a QR-IBAN, which made the (correct) SCOR path in `core/sales`
 * unreachable and left every business without a QR-IBAN unable to invoice at all. It now accepts any
 * valid IBAN and lets `buildQrBill` derive the reference type, which is where that decision belongs.
 *
 * The column therefore holds an IBAN of EITHER kind, and since 2026-07-25 it is called
 * `workspace.creditor_iban` and says so, next to `creditor_name` and `creditor_address`. It was
 * `qr_iban` for as long as only one kind was storable; existing files are carried across by
 * generation 2 in `core/store/migrations.ts`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isValidIban } from './iban.js';
import { firstDisallowedQrChar, isQrCreditorIban, qrAddressValueIssues } from '../sales/qrbill.js';
import { addressParts, addressVersion, currentAddress, sameAddress } from './addressVersion.js';
import { LEGAL_FORMS } from './enums.js';
import { writeCompanyFacts, type CompanyFacts } from './companyTrace.js';
import { listFieldValues } from '../customization/fields.js';
import { isLedgerLocked } from './ledgerLock.js';
import { getSetting } from '../settings/settings.js';
import { profileChangeCount, profileChanges, withProfileHistory } from './profileHistory.js';
import { ownVatNumberExpected, readOwnVatNumber } from './ownVatNumber.js';
import { readUid, uidCheckDigitValid } from './uid.js';
import { PAYMENT_TERMS_MAX_DAYS, isWorkspaceTermsDays, judgeTermsRule, termsRuleAnswer, workspaceDefaultTerms } from './paymentTerms.js';

export interface CreditorAddress {
  street: string;
  /** Absent for a company without a house number: the QR-bill carries the element empty (SIX IG v2.3). */
  buildingNo?: string;
  zip: string;
  town: string;
  country: string;
}

export interface SetCreditorProfileInput {
  /**
   * The creditor name. OPTIONAL since F-09 (2026-09-06): an absent name defaults to the workspace's
   * company name, which is what it is for every SME that does not invoice under a second name. An
   * explicit blank string is still `invalid_name`: a caller that names a field and leaves it empty
   * has made a mistake, and a silent default would hide it.
   */
  creditorName?: string;
  /**
   * The structured QR-bill address. OPTIONAL since F-09 (2026-09-06): the first-hour path captures
   * the IBAN with the company name and legal form on ONE panel (J1.1 ideal step 3), and the address
   * is needed only when the first QR-bill renders. An ABSENT address (undefined, null, or an object
   * whose five fields are all blank) leaves the stored address untouched and saves the name and IBAN;
   * `buildQrBill` still refuses `needs_creditor_address` at render time, so nothing filing-grade can
   * go out without it. A PARTIAL address (some fields filled, some blank) is still refused with
   * `needs_structured_address`: half an address is a mistake, not a deferral.
   */
  address?: CreditorAddress | Partial<CreditorAddress> | null;
  /**
   * The creditor IBAN, a QR-IBAN or a plain one. The field keeps its name because it is the
   * agent-facing wire name of `set_creditor_profile` and renaming it would break every caller; what
   * changed is what it accepts. `iban` is accepted as an alias so an agent that spells it the honest
   * way is not refused.
   */
  qrIban?: string;
  /** Alias for `qrIban`. When both are given, this one wins: it is the less ambiguous spelling. */
  iban?: string;
  /**
   * Takes the stored account out. An act of its own: null and an absent `iban` keep the account and an empty text is still
   * `invalid_iban`, so a blank form field never removes where customers pay. Never together with an IBAN.
   */
  removeIban?: boolean;
  /**
   * The `addressVersion` this address was typed against. When the stored address is another one by now, nothing of the call
   * is stored and the refusal (`address_changed_since`) carries the current one. Absent: no such check.
   */
  seen?: string;
}

/**
 * Reject a value that leaves the Swiss QR Code permitted character set (SIX IG v2.3 §4.1.1).
 *
 * This is the CREDITOR half of the injection guard, the twin of `validateContactCharset` in
 * `core/sales/contact.ts`. The creditor name and structured address ARE the QR-bill's Creditor
 * block, and the payload is elements joined with CR+LF, so a CR or an LF stored here would later
 * inject an SPC element, shift everything below it by one, and leave `Amt` empty: the guideline's
 * OPEN form, payable with any amount the payer types. `validateQrBill` and the encoder refuse it at
 * the far end too, but refusing it HERE means the bad row never lands, so an operator learns at the
 * point of typing rather than at the point of billing.
 *
 * The character set is defined ONCE, in `core/sales/qrbill.ts`, and imported. A second table here
 * would be a second thing to keep in step with the guideline, which is how the two halves of a rule
 * drift apart.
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

/** Every creditor field that reaches the QR-bill payload, checked against §4.1.1. */
function validateCreditorCharset(input: { creditorName: string | undefined; address: CreditorAddress | undefined }): Result | null {
  return (
    validateQrCharset('creditorName', input.creditorName) ??
    validateQrCharset('address.street', input.address?.street) ??
    validateQrCharset('address.buildingNo', input.address?.buildingNo) ??
    validateQrCharset('address.zip', input.address?.zip) ??
    validateQrCharset('address.town', input.address?.town) ??
    validateQrCharset('address.country', input.address?.country)
  );
}

/** The creditor input's own name for each QR address element, so a refusal names the field typed. */
const CREDITOR_FIELD_OF: Readonly<Record<string, string>> = {
  name: 'creditorName',
  street: 'address.street',
  buildingNo: 'address.buildingNo',
  postalCode: 'address.zip',
  town: 'address.town',
  country: 'address.country',
};

/**
 * The QR-bill's value rules over the creditor block, from the ONE chokepoint `validateQrBill` uses
 * (`qrAddressValueIssues`, critic phase0-installable r1, P0.4e-6): a country the payment part would
 * refuse (`invalid_country`) or an element over its IG maximum (`field_too_long`) is refused where it
 * is typed, rather than stored and discovered at issue as an invoice with no payment part.
 */
function validateCreditorQrValues(input: { creditorName: string | undefined; address: CreditorAddress | undefined }): Result | null {
  const a = input.address;
  const issue = qrAddressValueIssues({
    name: input.creditorName,
    ...(a !== undefined ? { street: a.street, buildingNo: a.buildingNo, postalCode: a.zip, town: a.town, country: a.country } : {}),
  })[0];
  if (issue === undefined) return null;
  const field = CREDITOR_FIELD_OF[issue.field] ?? issue.field;
  if (issue.reason === 'not_iso_3166') return err('invalid_country', { field, country: a?.country, expected: 'ISO 3166-1 alpha-2, e.g. CH' });
  return err('field_too_long', { field, max: issue.max });
}

function isStructuredAddress(address: unknown): address is CreditorAddress {
  if (typeof address !== 'object' || address === null) return false;
  const a = address as Record<string, unknown>;
  if (a.buildingNo !== undefined && a.buildingNo !== null && typeof a.buildingNo !== 'string') return false;
  return (['street', 'zip', 'town', 'country'] as const).every((field) => typeof a[field] === 'string' && (a[field] as string).trim().length > 0);
}

/** The address as it is stored: a blank house number is no house number, so no reader prints a blank for it. */
function storedAddressOf(address: CreditorAddress): string {
  const { buildingNo, ...rest } = address;
  return JSON.stringify((buildingNo ?? '').trim() === '' ? rest : address);
}

/** An address the caller did not give: absent, null, or every one of the five fields blank. */
function isAbsentAddress(address: unknown): boolean {
  if (address === undefined || address === null) return true;
  if (typeof address !== 'object') return false;
  const a = address as Record<string, unknown>;
  return (['street', 'buildingNo', 'zip', 'town', 'country'] as const).every(
    (field) => a[field] === undefined || a[field] === null || (typeof a[field] === 'string' && (a[field] as string).trim().length === 0),
  );
}

interface CreditorRow {
  name: string;
  creditor_name: string | null;
  creditor_address: string | null;
  creditor_iban: string | null;
}

type CreditorPlan = { facts: CompanyFacts; unchanged: boolean };

/**
 * Judges a call against what is stored now and says what it writes: only what the call names, so an address entered here
 * never puts back an IBAN that somebody else changed meanwhile. A refusal stores nothing.
 */
function creditorPlan(ctx: WorkspaceContext, input: SetCreditorProfileInput): Result<{ plan: CreditorPlan }> {
  const row = ctx.store.db
    .prepare('SELECT name, creditor_name, creditor_address, creditor_iban FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as CreditorRow | undefined;

  // The creditor name defaults to the company name (F-09); an explicit blank is still a mistake.
  if (input.creditorName !== undefined && (typeof input.creditorName !== 'string' || input.creditorName.trim().length === 0)) {
    return err('invalid_name');
  }
  // An OMITTED name keeps the stored one and takes the company name only while none is stored.
  const creditorName = input.creditorName !== undefined ? input.creditorName.trim() : (row?.creditor_name ?? null) === null ? (row?.name ?? '') : undefined;
  if (creditorName !== undefined && creditorName.length === 0) return err('invalid_name');

  // F-09: no address given keeps whatever is stored (possibly nothing); a partial one is refused.
  const addressGiven = !isAbsentAddress(input.address);
  if (addressGiven && !isStructuredAddress(input.address)) {
    return err('needs_structured_address');
  }
  const address = addressGiven ? (input.address as CreditorAddress) : undefined;
  if (input.seen !== undefined && (typeof input.seen !== 'string' || address === undefined)) {
    return err('invalid_input', { field: 'seen', expected: 'the addressVersion of get_company_profile, together with an address' });
  }
  const illegal = validateCreditorCharset({ creditorName, address });
  if (illegal !== null && !illegal.ok) return illegal;
  const outOfRule = validateCreditorQrValues({ creditorName, address });
  if (outOfRule !== null && !outOfRule.ok) return outOfRule;

  const cleared = input.removeIban === true;
  // Null counts as not named, like an absent one: only `removeIban` takes the account out.
  const iban = input.iban ?? input.qrIban ?? undefined;
  if (cleared && iban !== undefined) {
    return err('invalid_iban', { field: 'removeIban', reason: 'an IBAN and removeIban in one call contradict each other' });
  }
  // Only the IBAN's own validity is checked here. Whether it is a QR-IBAN decides the REFERENCE
  // TYPE, not whether it may be stored, and that decision belongs to `buildQrBill`.
  if (iban !== undefined && !isValidIban(iban)) {
    return err('invalid_iban', { iban });
  }
  // P0.4e-7 (critic phase0-installable r1): a valid IBAN outside CH/LI can never carry a Swiss QR-bill
  // (`validateQrBill`'s own rule, `isQrCreditorIban`), so the creditor account refuses it.
  if (iban !== undefined && !isQrCreditorIban(iban)) {
    return err('iban_not_ch_li', { iban });
  }

  const stored = row?.creditor_address ?? null;
  const unchanged = address !== undefined && sameAddress(addressParts(address), addressParts(stored === null || stored === '' ? null : JSON.parse(stored)));
  if (address !== undefined && !unchanged && input.seen !== undefined && input.seen !== addressVersion(ctx, stored)) {
    return err('address_changed_since', { current: currentAddress(ctx, stored) });
  }
  // Swiss Post knows four digits only, in Switzerland and in Liechtenstein; another country's form is its own. An address on
  // file already is not judged again.
  if (address !== undefined && !unchanged && ['CH', 'LI'].includes(address.country.trim().toUpperCase()) && !/^\d{4}$/.test(address.zip.trim())) {
    return err('invalid_postcode', { field: 'address.zip', zip: address.zip, country: address.country, expected: 'four digits' });
  }
  const facts: CompanyFacts = {
    ...(creditorName !== undefined ? { creditor_name: creditorName } : {}),
    ...(address !== undefined && !unchanged ? { creditor_address: storedAddressOf(address) } : {}),
    ...(cleared || iban !== undefined ? { creditor_iban: iban ?? null } : {}),
  };
  return ok({ plan: { facts, unchanged } });
}

/** What `set_creditor_profile` would refuse, asked before a proposal is filed. Reads only. */
export function prevalidateCreditorProfile(ctx: WorkspaceContext, input: SetCreditorProfileInput): Result {
  const judged = creditorPlan(ctx, input);
  return judged.ok ? ok() : judged;
}

export function setCreditorProfile(ctx: WorkspaceContext, input: SetCreditorProfileInput): Result {
  // One transaction around the judging, the write, its history and the version answered.
  return ctx.store.tx(() => {
    const answer = withProfileHistory(ctx, () => {
      const judged = creditorPlan(ctx, input);
      if (!judged.ok) return judged;
      const { facts, unchanged } = judged.plan;
      writeCompanyFacts(ctx, facts);
      return ok(unchanged ? { unchanged } : {});
    });
    if (!answer.ok) return answer;
    const { address } = ctx.store.db.prepare('SELECT creditor_address AS address FROM workspace WHERE id = ?').get(ctx.workspaceId) as { address: string | null };
    return ok({ ...answer, addressVersion: addressVersion(ctx, address) });
  });
}

/** ESTV UID (`CHE-###.###.###`) and the VAT number (`CHE-###.###.### MWST`), format-checked offline. */

export interface UpdateCompanyProfileInput {
  name?: string;
  legalForm?: string;
  uid?: string;
  mwstNo?: string;
  /**
   * D163: the workspace default Zahlungsfrist in days, 0 to 365. Absent keeps what is stored; null
   * clears it (documents then fall due on their own date unless the counterparty has terms).
   */
  defaultPaymentTermsDays?: number | null;
  /** A00 §12: how those days are counted. Absent keeps what is stored; null is plain days; cleared days clear it too. */
  defaultPaymentTermsRule?: string | null;
  /**
   * What a new `name` does to the name on invoices, for this one call: `follow` (it goes along while the two are the
   * same), `keep` (it stays as it is) or `same` (it becomes the company name whatever it was; needs no new name). Absent:
   * the setting `company.invoice_name_follows`.
   */
  invoiceName?: 'follow' | 'keep' | 'same';
  /**
   * What the VAT number does, for this one call, read from what is stored when the write runs: `follow` (it goes along with
   * a new UID while it is that UID with its suffix, or while a registered company has none yet) or `same` (it becomes the
   * UID with its suffix whatever it was). Absent: it changes only by `mwstNo`. Never together with `mwstNo`.
   */
  vatNumber?: 'follow' | 'same';
}

/**
 * Update the company identity fields and the workspace default Zahlungsfrist. `uid` and `mwstNo` are
 * shape-validated against the ESTV formats (offline format check only, no UID-register lookup, §3).
 * Every field is validated before anything is written, so a refusal stores nothing. Nothing here posts.
 * An absolute set: a replay re-asserts the same state, which is why the verb carries no idempotency key.
 */
export function updateCompanyProfile(ctx: WorkspaceContext, input: UpdateCompanyProfileInput): Result {
  const judged = profilePlan(ctx, input);
  if (!judged.ok) return judged;
  const facts = judged.facts;
  if (Object.keys(facts).length === 0) return ok();
  return withProfileHistory(ctx, () => {
    writeCompanyFacts(ctx, facts);
    return ok();
  });
}

/** The refusals of `updateCompanyProfile`, for a proposal before it is filed. Writes nothing. */
export function prevalidateCompanyProfile(ctx: WorkspaceContext, input: UpdateCompanyProfileInput): Result | undefined {
  const judged = profilePlan(ctx, input);
  return judged.ok ? undefined : judged;
}

/** Judges a call against what is stored now and says what it writes. */
function profilePlan(ctx: WorkspaceContext, input: UpdateCompanyProfileInput): Result<{ facts: CompanyFacts }> {
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.trim().length === 0)) return err('invalid_name');
  if (input.invoiceName !== undefined && !['follow', 'keep', 'same'].includes(input.invoiceName)) {
    return err('invalid_input', { field: 'invoiceName', expected: ['follow', 'keep', 'same'] });
  }
  if (input.vatNumber !== undefined && !['follow', 'same'].includes(input.vatNumber)) return err('invalid_input', { field: 'vatNumber', expected: ['follow', 'same'] });
  if (input.vatNumber !== undefined && input.mwstNo !== undefined) return err('invalid_input', { field: 'vatNumber', reason: 'a VAT number and what becomes of it in one call contradict each other' });
  if (input.legalForm !== undefined && !LEGAL_FORMS.has(input.legalForm)) {
    return err('invalid_legal_form', { legalForm: input.legalForm });
  }
  // Only null takes the number out: a number or a list sent in its place is refused, never read as «empty».
  if (input.uid !== undefined && input.uid !== null && typeof input.uid !== 'string') {
    return err('invalid_uid', { uid: input.uid, expected: 'CHE-###.###.###' });
  }
  // A UID is read the way people type it and stored in one form.
  const uid = typeof input.uid === 'string' ? readUid(input.uid) : null;
  if (typeof input.uid === 'string') {
    if (uid === null) return err('invalid_uid', { uid: input.uid, expected: 'CHE-###.###.###' });
    // The number that is stored already is not judged again: an old book keeps its UID and can still be renamed.
    if (uid !== storedUid(ctx) && getSetting<string>(ctx, 'company.uid_check') === 'check_digit' && !uidCheckDigitValid(uid.replace(/[^A-Z0-9]/g, ''))) {
      return err('invalid_uid', { uid: input.uid, reason: 'check_digit', expected: 'a UID whose ninth digit is the check digit of the first eight', setting: 'company.uid_check' });
    }
  }
  const vatNumber = input.mwstNo === undefined || input.mwstNo === null ? { value: input.mwstNo } : readOwnVatNumber(ctx, input.mwstNo);
  if ('reason' in vatNumber) return err('invalid_mwst_no', { mwstNo: input.mwstNo, ...ownVatNumberExpected(vatNumber.reason) });
  const mwstNo = vatNumber.value;
  if (
    input.defaultPaymentTermsDays !== undefined &&
    input.defaultPaymentTermsDays !== null &&
    !isWorkspaceTermsDays(input.defaultPaymentTermsDays)
  ) {
    return err('invalid_payment_terms_days', {
      field: 'defaultPaymentTermsDays',
      defaultPaymentTermsDays: input.defaultPaymentTermsDays,
      min: 0,
      max: PAYMENT_TERMS_MAX_DAYS,
    });
  }
  const terms = judgeTermsRule(
    'defaultPaymentTermsRule',
    { days: input.defaultPaymentTermsDays, rule: input.defaultPaymentTermsRule },
    workspaceDefaultTerms(ctx),
  );
  if ('refusal' in terms) return terms.refusal;

  const facts: CompanyFacts = {
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.legalForm !== undefined ? { legal_form: input.legalForm } : {}),
    ...(input.uid !== undefined ? { uid } : {}),
    ...(mwstNo !== undefined ? { mwst_no: mwstNo } : {}),
    ...(input.defaultPaymentTermsDays !== undefined ? { default_payment_terms_days: input.defaultPaymentTermsDays } : {}),
    ...(terms.write !== undefined ? { default_payment_terms_rule: terms.write } : {}),
  };
  if (input.vatNumber === 'same' || (input.vatNumber === 'follow' && input.uid !== undefined && vatNumberFollows(ctx))) {
    const lead = input.uid === undefined ? storedUid(ctx) : uid;
    // A UID from before the check digit makes no VAT number either. Asked for by name it is refused; what only goes along
    // stays as it is, so an old book can still be saved with its UID.
    const made = lead === null ? { value: null } : readOwnVatNumber(ctx, `${lead} MWST`);
    if (!('reason' in made)) facts.mwst_no = made.value;
    else if (input.vatNumber === 'same') return err('invalid_mwst_no', { mwstNo: `${lead} MWST`, ...ownVatNumberExpected(made.reason) });
  }
  // The name on invoices follows the company name as long as the two are the same: a company that never invoiced under a
  // second name does not go on printing its old one. A name of its own stays. What follows is held to the rules of the
  // QR-bill as if it were typed there; a longer company name needs a name of its own for the invoices first.
  const follows = input.invoiceName === 'same' || (input.name !== undefined && (input.invoiceName === undefined ? invoiceNameFollows(ctx) : input.invoiceName === 'follow' && invoiceNameIsName(ctx)));
  if (!follows) return ok({ facts });
  const creditorName = input.name?.trim() ?? storedName(ctx);
  const bad = validateQrCharset('creditorName', creditorName) ?? validateCreditorQrValues({ creditorName, address: undefined });
  if (bad !== null && !bad.ok) return bad;
  return ok({ facts: { ...facts, creditor_name: creditorName } });
}

/** The UID on file in the one form `readUid` answers. */
function storedUid(ctx: WorkspaceContext): string | null {
  const { uid } = ctx.store.db.prepare('SELECT uid FROM workspace WHERE id = ?').get(ctx.workspaceId) as { uid: string | null };
  return uid === null ? null : (readUid(uid) ?? uid);
}

function storedName(ctx: WorkspaceContext): string {
  return (ctx.store.db.prepare('SELECT name FROM workspace WHERE id = ?').get(ctx.workspaceId) as { name: string }).name;
}

/** Is the VAT number the UID with its suffix, or still to come in a company that is registered? */
function vatNumberFollows(ctx: WorkspaceContext): boolean {
  const w = ctx.store.db.prepare('SELECT uid, mwst_no, vat_method FROM workspace WHERE id = ?').get(ctx.workspaceId) as { uid: string | null; mwst_no: string | null; vat_method: string | null };
  if (w.mwst_no !== null) return w.uid !== null && w.mwst_no === `${storedUid(ctx)} MWST`;
  return w.vat_method !== null && w.vat_method !== 'none';
}

/** Does a new company name also become the name on invoices (`company.invoice_name_follows`, while the two are the same)? */
function invoiceNameFollows(ctx: WorkspaceContext): boolean {
  return getSetting<boolean>(ctx, 'company.invoice_name_follows') && invoiceNameIsName(ctx);
}

function invoiceNameIsName(ctx: WorkspaceContext): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM workspace WHERE id = ? AND creditor_name = name').get(ctx.workspaceId) !== undefined;
}

interface WorkspaceRow {
  id: string;
  name: string;
  legal_form: string | null;
  base_currency: string;
  fiscal_year_start: string;
  vat_method: string | null;
  vat_accounting: string | null;
  creditor_name: string | null;
  creditor_address: string | null;
  creditor_iban: string | null;
  uid: string | null;
  mwst_no: string | null;
  created_at: string;
  default_payment_terms_days: number | null;
  default_payment_terms_rule: string | null;
}

const PROFILE_CHANGES_MAX = 200;

/** The company's own fields that hold a value, archived ones and drafts left out. */
function ownFields(ctx: WorkspaceContext): { key: string; type: string; labelI18n: Record<string, string>; value: unknown }[] {
  const read = listFieldValues(ctx, { entityKind: 'workspace', entityId: ctx.workspaceId });
  if (!read.ok) return [];
  const values = read.values as { key: string; type: string; labelI18n: Record<string, string>; value: unknown; archived: boolean; draft: boolean }[];
  return values.filter((v) => !v.archived && !v.draft).map(({ key, type, labelI18n, value }) => ({ key, type, labelI18n, value }));
}

/** The profile. `changes` (1 to 200) adds the newest changes, field by field; `changeCount` always says how many there are. */
export function getCompanyProfile(ctx: WorkspaceContext, input: { changes?: number } = {}): Result {
  const wanted = input.changes;
  if (wanted !== undefined && (!Number.isSafeInteger(wanted) || wanted < 1 || wanted > PROFILE_CHANGES_MAX)) {
    return err('invalid_input', { field: 'changes', min: 1, max: PROFILE_CHANGES_MAX });
  }
  const row = ctx.store.db
    .prepare('SELECT * FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as WorkspaceRow | undefined;
  if (row === undefined) {
    return err('not_found', { workspaceId: ctx.workspaceId });
  }
  return ok({
    profile: {
      workspaceId: row.id,
      name: row.name,
      legalForm: row.legal_form,
      baseCurrency: row.base_currency,
      fiscalYearStart: row.fiscal_year_start,
      vatMethod: row.vat_method,
      vatAccounting: row.vat_accounting,
      creditorName: row.creditor_name,
      // Whether the next company name also becomes the name on invoices.
      invoiceNameFollows: invoiceNameFollows(ctx),
      creditorAddress: row.creditor_address === null ? null : JSON.parse(row.creditor_address),
      // Send it back as `seen` with an address (`set_creditor_profile`).
      addressVersion: addressVersion(ctx, row.creditor_address),
      // The stored creditor IBAN, of EITHER kind (M-2), under the one name it has.
      //
      // This used to ship a second key, `qrIban`, carrying the same value: the read name the Studio
      // was written against, kept alive for one slot because dropping it in the same pass as the
      // column rename would have broken surfaces other agents held. Every reader has since moved,
      // so the alias is gone. Two keys for one row field is a permanent invitation to write code
      // against the wrong one, and the name was wrong besides: the column holds a QR-IBAN or a plain
      // one, and a plain one is what makes a SCOR bill.
      //
      // The INPUT alias on `set_creditor_profile` is a different question and stays: it is a
      // published agent-facing wire name, and callers that send it are outside this repo.
      creditorIban: row.creditor_iban,
      uid: row.uid,
      mwstNo: row.mwst_no,
      // D163: the workspace default Zahlungsfrist in days, or null when none is set. A document whose
      // counterparty has no terms of its own falls due this many days after its date.
      defaultPaymentTermsDays: row.default_payment_terms_days ?? null,
      ...termsRuleAnswer('defaultPaymentTermsRule', row.default_payment_terms_rule),
      createdAt: row.created_at,
      // §H-FX: base currency and fiscal-year start freeze once an entry is posted. The read reports
      // it so a client can disable the two controls AT the control, instead of letting the operator
      // type a change and only learn at save time that `set_fiscal_config` refuses it.
      ledgerLocked: isLedgerLocked(ctx),
      changeCount: profileChangeCount(ctx),
      // G00: the company's own fields that hold a value (`field_value_set`, entityKind workspace), live ones only.
      customFields: ownFields(ctx),
    },
    ...(wanted === undefined ? {} : { changes: profileChanges(ctx, wanted) }),
  });
}
