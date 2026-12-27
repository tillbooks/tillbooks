/**
 * D163 (owner pick, 04.10.2026: "Workspace default terms"): THE ONE due-date derivation.
 *
 * A document's Fälligkeit is, in this order:
 *
 *  1. the due date the document names explicitly;
 *  2. otherwise the document date plus the COUNTERPARTY's own Zahlungsfrist (`contact.payment_terms_days`);
 *  3. otherwise the document date plus the WORKSPACE default (`workspace.default_payment_terms_days`,
 *     set in the Firmenprofil);
 *  4. otherwise the document date itself (0 days), which is what every document fell due on before
 *     the workspace default existed.
 *
 * HOW THE DAYS ARE COUNTED (A00 §12, US-A00.7) stands beside them: `payment_terms_rule` and its workspace twin, NULL for
 * plain days (`./paymentTermsRule.ts`). Days and rule are ONE pair from ONE step: a contact with days and no rule counts
 * plain days whatever the workspace's rule is, so no contact of before ever changes its due date.
 *
 * `null` and `0` are different facts at steps 2 and 3. A contact whose terms are `null` has none of
 * its own and takes the workspace default; a contact whose terms are `0` is due IMMEDIATELY and does
 * not. The contact column held 0 for both until generation 10 (`core/store/migrations.ts`), because
 * `createContact` stored 0 whenever no terms were given.
 *
 * Both money halves derive through here and nowhere else: a sales invoice when it is issued without a
 * stored due date (`transitionDocument`, the issue path), and a vendor bill recorded without one
 * (A17's `prepareBill`). A due date is never written by a reader: once a document carries one, it
 * keeps it (an issued or posted document's due date is not re-derived when the terms change later).
 *
 * The Studio mirrors `deriveDueDate` in `app/src/surfaces/Bills/model.ts` (`defaultDueDate`), held to
 * this function day for day by `test/purchase/studio-bills-defaults.test.mjs`.
 *
 * §H-TENANT: both reads are fenced by `workspace_id`.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { PAYMENT_TERMS_RULES, dueDateByRule, isPaymentTermsRule, paymentTermsRuleOf, type PaymentTermsRule } from './paymentTermsRule.js';

/**
 * The longest Zahlungsfrist accepted, in days, for the workspace default AND for a contact's own terms
 * (critic M1). Anything longer is a typo, not a term: an unbounded contact term once threw a RangeError
 * out of the issue path, and a slightly smaller one stored the due date '+010240-04' on an immutable
 * issued invoice.
 */
export const PAYMENT_TERMS_MAX_DAYS = 365;

/** The Zahlungsfrist a NEW workspace starts with (owner pick, 07.10.2026: "Preset 30 days for new"). */
export const NEW_WORKSPACE_PAYMENT_TERMS_DAYS = 30;

/** A Zahlungsfrist the settings may store: a whole number of days from 0 to 365. */
export function isPaymentTermsDays(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= PAYMENT_TERMS_MAX_DAYS;
}

/** The workspace default's validator: the one range, under the name the setting's callers use. */
export const isWorkspaceTermsDays = isPaymentTermsDays;

/**
 * A Zahlungsfrist a document can be counted with, or null. A STORED value outside 0 to 365 (a row
 * written before the bound existed) is "no usable terms" and falls through to the next rule, so the
 * derivation never throws and never produces a date that is not a calendar day.
 */
function usableDays(value: number | null | undefined): number | null {
  return isPaymentTermsDays(value) ? value : null;
}

export interface DueDateInput {
  /** The due date the document names, if any. Blank counts as none. */
  dueDate?: string | null | undefined;
  /** The date the terms count from: the invoice's issue date, the bill's bill date (ISO `YYYY-MM-DD`). */
  documentDate: string;
  /** The counterparty's own terms: null means "none of its own", 0 means "due immediately". */
  contactTermsDays?: number | null | undefined;
  /** How the counterparty's days are counted; absent or null is plain days. Only read with its days. */
  contactTermsRule?: string | null | undefined;
  /** The workspace default terms, or null when none is set. */
  workspaceDefaultDays?: number | null | undefined;
  /** How the workspace's days are counted; absent or null is plain days. Only read with its days. */
  workspaceDefaultRule?: string | null | undefined;
}

/** Which rule a derived due date came from, for a caller that wants to say so. */
export type DueDateSource = 'explicit' | 'contact' | 'workspace' | 'document_date';

/**
 * The pure derivation: explicit, else document date + (contact terms ?? workspace default ?? 0), counted by the rule
 * that stands beside those same days. `rule` is answered only when it is not plain days.
 * UTC calendar days, so a month end and 29 February land on the same day for every caller.
 */
export function deriveDueDate(input: DueDateInput): { dueDate: string; source: DueDateSource; days: number; rule?: PaymentTermsRule } {
  if (typeof input.dueDate === 'string' && input.dueDate.length > 0) {
    return { dueDate: input.dueDate, source: 'explicit', days: 0 };
  }
  const contact = usableDays(input.contactTermsDays);
  const workspace = usableDays(input.workspaceDefaultDays);
  const days = contact ?? workspace ?? 0;
  const source: DueDateSource = contact !== null ? 'contact' : workspace !== null ? 'workspace' : 'document_date';
  const rule = paymentTermsRuleOf(contact !== null ? input.contactTermsRule : workspace !== null ? input.workspaceDefaultRule : null);
  return { dueDate: dueDateByRule(input.documentDate, days, rule), source, days, ...(rule === 'days' ? {} : { rule }) };
}

/** The stored form of a rule: plain days is NULL, the one normal form. */
export function storedTermsRule(rule: string | null | undefined): PaymentTermsRule | null {
  const known = paymentTermsRuleOf(rule);
  return known === 'days' ? null : known;
}

/** The rule as an answer carries it: nothing at all for plain days, so a book that never uses it answers as before. */
export function termsRuleAnswer<K extends string>(field: K, stored: string | null | undefined): Partial<Record<K, PaymentTermsRule>> {
  const rule = storedTermsRule(stored);
  return rule === null ? {} : ({ [field]: rule } as Record<K, PaymentTermsRule>);
}

/**
 * Judge the days and the rule a write names against what is stored, for every row that holds the pair (the workspace, a
 * contact, an order). Absent keeps what is stored; days `null` clears the rule with them; a rule other than `days` needs
 * days. Answers the refusal, or the value to write into the rule's column (`undefined`: leave it alone). The days
 * themselves are judged by the caller, as before.
 */
export function judgeTermsRule(
  field: string,
  input: { days: number | null | undefined; rule: string | null | undefined },
  stored: { days: number | null },
): { refusal: Err } | { write: PaymentTermsRule | null | undefined } {
  if (input.rule === undefined) return { write: input.days === null ? null : undefined };
  if (input.rule !== null && !isPaymentTermsRule(input.rule)) {
    return { refusal: err('invalid_payment_terms_rule', { field, [field]: input.rule, allowed: [...PAYMENT_TERMS_RULES] }) as Err };
  }
  const write = storedTermsRule(input.rule);
  const days = input.days === undefined ? stored.days : input.days;
  if (write !== null && days === null) return { refusal: err('invalid_payment_terms_rule', { field, [field]: input.rule, reason: 'needs_days' }) as Err };
  return { write };
}

/** A Zahlungsfrist as a row stores it: the days, and how they are counted. */
export interface StoredTerms {
  days: number | null;
  rule: string | null;
}
const NO_TERMS: StoredTerms = { days: null, rule: null };

/** The workspace's default terms; days null when none are set. */
export function workspaceDefaultTerms(ctx: WorkspaceContext): StoredTerms {
  return (
    (ctx.store.db
      .prepare('SELECT default_payment_terms_days AS days, default_payment_terms_rule AS rule FROM workspace WHERE id = ?')
      .get(ctx.workspaceId) as StoredTerms | undefined) ?? NO_TERMS
  );
}

/** A contact's own terms; days null when it has none (or is not in this tenant). */
export function contactTerms(ctx: WorkspaceContext, contactId: string | null): StoredTerms {
  if (contactId === null) return NO_TERMS;
  return (
    (ctx.store.db
      .prepare('SELECT payment_terms_days AS days, payment_terms_rule AS rule FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, contactId) as StoredTerms | undefined) ?? NO_TERMS
  );
}

/** The workspace's default Zahlungsfrist in days, or null when none is set. */
export function workspaceDefaultTermsDays(ctx: WorkspaceContext): number | null {
  return usableDays(workspaceDefaultTerms(ctx).days);
}

/** A contact's own Zahlungsfrist in days, or null when it has none (or is not in this tenant). */
export function contactTermsDays(ctx: WorkspaceContext, contactId: string | null): number | null {
  return usableDays(contactTerms(ctx, contactId).days);
}

/** The due date a document of `contactId` dated `documentDate` gets, with the stored terms read here. */
export function dueDateFor(
  ctx: WorkspaceContext,
  input: { contactId: string | null; documentDate: string; dueDate?: string | null | undefined },
): string {
  const contact = contactTerms(ctx, input.contactId);
  const workspace = workspaceDefaultTerms(ctx);
  return deriveDueDate({
    dueDate: input.dueDate,
    documentDate: input.documentDate,
    contactTermsDays: contact.days,
    contactTermsRule: contact.rule,
    workspaceDefaultDays: workspace.days,
    workspaceDefaultRule: workspace.rule,
  }).dueDate;
}

/**
 * The due date a document of this contact would get, when the terms that would apply are counted by a rule; null for plain
 * days. For a reader that assumes a number of days where nothing is issued yet (the Liquiditätsplan): under a rule there
 * is no such number, so it takes the real day; without one its assumption stays what it was.
 */
export function ruledDueDate(ctx: WorkspaceContext, contactId: string, documentDate: string): string | null {
  const own = contactTerms(ctx, contactId);
  const terms = usableDays(own.days) !== null ? own : workspaceDefaultTerms(ctx);
  const days = usableDays(terms.days);
  const rule = paymentTermsRuleOf(terms.rule);
  return days === null || rule === 'days' ? null : dueDateByRule(documentDate, days, rule);
}

/** The due date of a document that may carry terms of its OWN (frozen from its order), else its contact's. */
export function documentDueDate(
  ctx: WorkspaceContext,
  doc: { contact_id: string | null; payment_terms_days?: number | null; payment_terms_rule?: string | null },
  documentDate: string,
): string {
  if (doc.payment_terms_days != null) {
    return deriveDueDate({ documentDate, contactTermsDays: doc.payment_terms_days, contactTermsRule: doc.payment_terms_rule }).dueDate;
  }
  return dueDateFor(ctx, { contactId: doc.contact_id, documentDate });
}
