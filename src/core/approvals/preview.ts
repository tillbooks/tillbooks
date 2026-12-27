/**
 * A44 S1, US-A44.57 (FR2.19): «WEG ZEIGEN», the route of a document or of typed values, before anything is
 * submitted. A READ with no side effect: it resolves the inputs of the pure evaluator (`./route.ts`) from the book
 * (the document, the kind's rules, its TILL-Standard row, the comparison) and lists who could decide each step.
 *
 * By document: the four kinds S1 reads (`DOCUMENT_KINDS`); the answer also carries the document's fingerprint, the
 * version a decision would bind (FR8.08). By typed values: every kind; an amount in another currency needs its rate
 * (`fxRate`, a decimal string), converted once to the Rappen by the site's own function: the bill's chokepoint
 * expression for a bill, else `approvalBaseMinor` (exact, half away from zero, the sign kept; the order change site's).
 *
 * Permission (H2): by document id, the capability of the verb that reads that document (`DOCUMENT_READ_VERB`), refused
 * `permission_denied` as that verb refuses it; the approvers carry names only for a caller who may `list_members`.
 *
 * Refusals: an unknown kind `unknown_kind`; a document of another workspace or none `not_found` (§H-TENANT, one
 * answer for both); a document id for a kind S1 does not read by id, or malformed values, `invalid_input`.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { bookToday } from '../time/day.js';
import { thresholdRuleOf } from '../settings/thresholdRule.js';
import { APPROVAL_KINDS, isApprovalKind } from './kinds.js';
import { DOCUMENT_KINDS, DOCUMENT_READ_VERB, documentFacts, isDocumentKind, type DocumentFacts } from './fingerprint.js';
import { latestRules } from './rules.js';
import { standardRow } from './standard.js';
import { route, type Route, type RouteInput } from './route.js';
import { approvalPersons, type ApprovalPerson } from './persons.js';
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { approvalBaseMinor, formatRate, parseRate } from '../fx/rateMath.js';
import { billApprovalBaseMinor } from '../purchase/vendorBill.js';
import { isRequisitionApprover } from '../procurement/requisition.js';

export interface RoutePreviewInput {
  kind?: unknown;
  documentId?: unknown;
  amountMinor?: unknown;
  currency?: unknown;
  fxRate?: unknown;
  date?: unknown;
}

export interface RoutePreview {
  route: Route;
  document: DocumentFacts | null;
  /** The book's base currency, the currency of every compared amount. */
  baseCurrency: string;
  /**
   * Who could decide each step, as the book stands now (the submitter not yet removed): `count` persons. `persons`
   * names them only when `approversNamed` (the caller may read the member roster, `list_members`); otherwise it holds
   * at most the caller themselves.
   */
  approvers: { step: number; count: number; persons: ApprovalPerson[] }[];
  approversNamed: boolean;
}

/**
 * The no-rule outcome of step 1. `approvals.no_rule_outcome` (`auto`, `hold`) joins the registry with
 * `approval_rules_set` in step 2 (docs/planning/a44-step1-questions.md Q3); until then no stored rule can exist and
 * a kind with no site passes, which is today.
 */
const NO_RULE_OUTCOME = 'auto' as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** May the caller read the member roster: every capability `list_members` itself asks (H2)? */
export function mayReadMembers(ctx: WorkspaceContext): boolean {
  return requiredCapabilitiesFor('list_members', {}).every((c) => ctx.capabilities.assert(c).ok);
}

export function previewRoute(ctx: WorkspaceContext, input: RoutePreviewInput): Result<{ preview: RoutePreview }> {
  if (!isApprovalKind(input.kind)) return err('unknown_kind', { field: 'kind', allowed: APPROVAL_KINDS });
  const kind = input.kind;
  const base = baseCurrencyOf(ctx);
  if (input.date !== undefined && (typeof input.date !== 'string' || !DAY.test(input.date))) return err('invalid_input', { field: 'date', reason: 'a day YYYY-MM-DD' });
  const date = typeof input.date === 'string' ? input.date : bookToday(ctx);

  let document: DocumentFacts | null = null;
  let amountBaseMinor: number | null = null;
  let amountGap: string | null = null;
  let currency = base;
  let submitterGoverned = false;

  if (input.documentId !== undefined) {
    if (typeof input.documentId !== 'string' || input.documentId.trim() === '') return err('invalid_input', { field: 'documentId', reason: 'a document id' });
    if (!isDocumentKind(kind)) return err('invalid_input', { field: 'documentId', reason: 'this kind is shown by typed values (amountMinor, currency) in this version', kinds: DOCUMENT_KINDS });
    // H2 (critic 20.12.2026, US-A44.57 «read right on the document»): the capability of the verb that reads this
    // document on its own, asked before the document is read, so «Weg zeigen» never answers what that verb refuses.
    for (const capability of requiredCapabilitiesFor(DOCUMENT_READ_VERB[kind], {})) {
      const held = ctx.capabilities.assert(capability);
      if (!held.ok) return held;
    }
    document = documentFacts(ctx, kind, input.documentId);
    if (document === null) return err('not_found', { documentId: input.documentId });
    amountBaseMinor = document.amountBaseMinor;
    amountGap = document.amountGap;
    currency = document.currency;
  } else {
    if (input.currency !== undefined) {
      if (typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency)) return err('invalid_input', { field: 'currency', reason: 'an ISO currency code' });
      currency = input.currency;
    }
    if (input.amountMinor !== undefined) {
      if (typeof input.amountMinor !== 'number' || !Number.isSafeInteger(input.amountMinor)) return err('invalid_input', { field: 'amountMinor', reason: 'whole minor units (Rappen, cents)' });
      if (currency === base) amountBaseMinor = input.amountMinor;
      else if (input.fxRate !== undefined) {
        // M1 (critic 20.12.2026): the rate is parsed exactly (`parseRate`, never a float), and the amount converted by
        // the site's own function: the bill's (`billApprovalBaseMinor`, the chokepoint's expression) for a bill, else
        // `approvalBaseMinor` (exact, half away from zero on the magnitude, the sign kept), which the order change
        // site compares too. A credit never rounds toward zero.
        const rateScaled = typeof input.fxRate === 'string' ? parseRate(input.fxRate) : null;
        if (rateScaled === null) return err('invalid_input', { field: 'fxRate', reason: 'a positive decimal rate as text, base currency per unit of the currency' });
        amountBaseMinor = kind === 'vendor_bill' ? billApprovalBaseMinor(input.amountMinor, currency, base, formatRate(rateScaled)) : approvalBaseMinor(input.amountMinor, rateScaled);
      } else amountGap = 'missing_fx_rate';
    }
  }

  const routeInput: RouteInput = { kind, amountBaseMinor, amountGap, currency, baseCurrency: base, company: ctx.workspaceId, date, submitterGoverned, decided: document?.decided ?? null };
  const standard = standardRow(ctx, kind);
  const r = route(routeInput, latestRules(ctx, kind), standard, { noRuleOutcome: NO_RULE_OUTCOME, comparison: thresholdRuleOf(ctx) });
  // H2: who could decide is the member roster; only a caller who may read it (`list_members`) sees names. Everybody
  // else sees how many, and themselves.
  const seesMembers = mayReadMembers(ctx);
  const approvers = r.steps.map((s) => {
    const holders = approvalPersons(ctx, s.right);
    // M2: a TILL-Standard step names its approvers by the site's own key and is matched the site's way (the actor
    // only, `isRequisitionApprover`); a stored rule's step (step 2) keeps the engine's match.
    const named = new Set(s.persons);
    const persons =
      s.persons.length === 0
        ? holders
        : r.source === 'standard'
          ? holders.filter((p) => isRequisitionApprover(named, p.actor))
          : holders.filter((p) => s.persons.includes(p.actor) || (p.userId !== null && s.persons.includes(p.userId)));
    return { step: s.step, count: persons.length, persons: seesMembers ? persons : persons.filter((p) => p.actor === ctx.actor) };
  });
  return ok({ preview: { route: r, document, baseCurrency: base, approvers, approversNamed: seesMembers } });
}
